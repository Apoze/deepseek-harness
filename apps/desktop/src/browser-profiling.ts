/** Bounded Chromium traces, CPU samples and heap reports for an agent tab. */
import { readFile } from 'node:fs/promises'
import { gzipSync, gunzipSync } from 'node:zlib'
import type { WebContents } from 'electron'
import type { BrowserAction } from '@deepseek-ai/dsh-client-ui-sidebar-browser/protocol'
import type { BrowserArtifacts } from './browser-artifacts.ts'
import type { BrowserDevTools } from './browser-devtools.ts'
import { z } from 'zod'

/** Actions handled by the profiling service. */
export type BrowserProfileAction = Extract<BrowserAction, { action: `trace.${string}` | `cpu.${string}` | `heap.${string}` }>

const maxProfile = 48 * 1024 * 1024
const traceEvent = z.object({ name: z.string(), pid: z.number(), ts: z.number().optional(), dur: z.number().optional(),
  ph: z.string().optional(), cat: z.string().optional() })
const cpuProfile = z.object({ startTime: z.number(), endTime: z.number(),
  nodes: z.array(z.object({ id: z.number(),
    callFrame: z.object({ functionName: z.string(), url: z.string(), lineNumber: z.number() }) })).optional(),
  samples: z.array(z.number()).optional(), timeDeltas: z.array(z.number()).optional() })
const heapProfile = z.object({ snapshot: z.object({ node_count: z.number(), edge_count: z.number(), meta: z.object({
  node_fields: z.array(z.string()), node_types: z.array(z.union([z.string(), z.array(z.string())])), edge_fields: z.array(z.string()),
  edge_types: z.array(z.union([z.string(), z.array(z.string())])),
}) }), nodes: z.array(z.number()), edges: z.array(z.number()), strings: z.array(z.string()) })

interface Recording {
  readonly timer: ReturnType<typeof setTimeout>
  stop(): Promise<object>
  release(): void
}

/** Own recordings and derived reports until this browser tab is closed. */
export class BrowserProfiling {
  private trace: Recording | undefined
  private cpu: Recording | undefined

  /** @param contents - approved guest. @param cdp - its CDP session. @param files - its artifacts. */
  constructor(private readonly contents: WebContents, private readonly cdp: BrowserDevTools, private readonly files: BrowserArtifacts) {
    contents.once('destroyed', () => { this.trace?.release(); this.cpu?.release() })
  }

  /** @param args - profiling action. @param signal - request lifetime. @returns a capture or bounded analysis. */
  async run(args: BrowserProfileAction, signal: AbortSignal): Promise<object> {
    switch (args.action) {
      case 'trace.start': return await this.startTrace(args.durationMs ?? 30_000)
      case 'trace.stop': return await this.stop('trace')
      case 'trace.analyze': return await this.analyzeTrace(args.fileId, args.limit ?? 20)
      case 'cpu.start': return await this.startCpu()
      case 'cpu.stop': return await this.stop('cpu')
      case 'cpu.analyze': return await this.analyzeCpu(args.fileId, args.limit ?? 20)
      case 'heap.snapshot': return await this.snapshotHeap(signal)
      case 'heap.summary': {
        const heap = await this.heap(args.fileId)
        const classes = classSummary(heap)
        return { count: heap.snapshot.node_count, edges: heap.snapshot.edge_count,
          selfBytes: classes.reduce((sum, item) => sum + item.bytes, 0), classes: classes.slice(0, args.limit ?? 20) }
      }
      case 'heap.query': {
        const heap = await this.heap(args.fileId)
        const query = args.name?.toLowerCase() ?? ''
        const limit = args.limit ?? 20
        let matches = 0
        const found: HeapNode[] = []
        for (const node of heapNodes(heap)) {
          if (!node.name.toLowerCase().includes(query)) continue
          matches++
          found.push(node)
          if (found.length > limit * 2) found.sort(byBytes).splice(limit)
        }
        return { nodes: found.sort(byBytes).slice(0, limit), truncated: matches > limit }
      }
      case 'heap.object': return inspectHeapObject(await this.heap(args.fileId), args.objectId, args.limit ?? 20)
      case 'heap.compare': {
        const [before, after] = await Promise.all([this.heap(args.before), this.heap(args.after)])
        const deltas = new Map<string, { name: string; countDelta: number; bytesDelta: number }>()
        for (const [heap, sign] of [[before, -1], [after, 1]] as const) {
          for (const entry of classSummary(heap)) {
            const delta = deltas.get(entry.name) ?? { name: entry.name, countDelta: 0, bytesDelta: 0 }
            delta.countDelta += entry.count * sign; delta.bytesDelta += entry.bytes * sign
            deltas.set(entry.name, delta)
          }
        }
        return { classes: [...deltas.values()].filter(item => item.countDelta !== 0 || item.bytesDelta !== 0)
          .sort((a, b) => Math.abs(b.bytesDelta) - Math.abs(a.bytesDelta)).slice(0, args.limit ?? 20) }
      }
    }
  }

  private recording(duration: number, finish: () => Promise<object>, cleanup: () => void = () => {}): Recording {
    let result: Promise<object> | undefined
    const stop = (): Promise<object> => {
      clearTimeout(timer)
      return result ??= finish().finally(cleanup)
    }
    const timer = setTimeout(() => { void stop().catch(() => {}) }, duration)
    timer.unref()
    return { timer, stop, release: () => { clearTimeout(timer); cleanup() } }
  }

  private async startTrace(duration: number): Promise<object> {
    if (this.trace !== undefined) throw new Error('Stop this tab’s previous trace first.')
    const pid = this.contents.getOSProcessId()
    const events: z.infer<typeof traceEvent>[] = []
    let truncated = false
    let bytes = 0
    const completed = Promise.withResolvers<boolean>()
    const off = this.cdp.observe((method, params) => {
      if (method === 'Tracing.tracingComplete') completed.resolve(Boolean(params.dataLossOccurred))
      if (method !== 'Tracing.dataCollected' || !Array.isArray(params.value)) return
      for (const value of params.value) {
        const parsed = traceEvent.safeParse(value)
        if (!parsed.success || parsed.data.pid !== pid) continue
        bytes += JSON.stringify(parsed.data).length
        if (bytes <= maxProfile) events.push(parsed.data)
        else truncated = true
      }
    })
    try {
      await this.cdp.send('Tracing.start', { categories: 'devtools.timeline,blink.user_timing,loading', transferMode: 'ReportEvents' })
    } catch (error) { off(); throw error }
    this.trace = this.recording(duration, async () => {
      await this.cdp.send('Tracing.end')
      let timeout: ReturnType<typeof setTimeout> | undefined
      const deadline = new Promise<true>((resolve) => { timeout = setTimeout(() => { resolve(true) }, 8000) })
      const dataLoss = await Promise.race([completed.promise, deadline]).finally(() => { clearTimeout(timeout) })
      const incomplete = truncated || dataLoss || this.contents.getOSProcessId() !== pid
      return await this.files.save('trace.json.gz', 'application/gzip',
        gzipSync(JSON.stringify({ traceEvents: events, incomplete })), 'trace')
    }, off)
    return { recording: 'trace', durationMs: duration }
  }

  private async startCpu(): Promise<object> {
    if (this.cpu !== undefined) throw new Error('Stop this tab’s previous CPU recording first.')
    await this.cdp.send('Profiler.enable')
    await this.cdp.send('Profiler.start')
    this.cpu = this.recording(30_000, async () => {
      const { profile } = z.object({ profile: z.unknown() }).parse(await this.cdp.send('Profiler.stop'))
      await this.cdp.send('Profiler.disable')
      return await this.files.save('cpu.cpuprofile', 'application/json', Buffer.from(JSON.stringify(profile)), 'cpu')
    })
    return { recording: 'cpu', durationMs: 30_000 }
  }

  private async stop(kind: 'trace' | 'cpu'): Promise<object> {
    const current = this[kind]
    if (current === undefined) throw new Error(`Start a ${kind} recording first.`)
    try { return await current.stop() } finally { this[kind] = undefined }
  }

  private async snapshotHeap(signal: AbortSignal): Promise<object> {
    const parts: string[] = []
    let bytes = 0
    const off = this.cdp.observe((method, params) => {
      if (method !== 'HeapProfiler.addHeapSnapshotChunk' || typeof params.chunk !== 'string') return
      bytes += Buffer.byteLength(params.chunk)
      if (bytes <= maxProfile) parts.push(params.chunk)
    })
    try { await this.cdp.send('HeapProfiler.takeHeapSnapshot', { reportProgress: false }) }
    finally { off() }
    signal.throwIfAborted()
    if (bytes > maxProfile) throw new Error('Chromium heap exceeds the bounded capture size.')
    return await this.files.save('page.heapsnapshot.gz', 'application/gzip', gzipSync(parts.join('')), 'heap')
  }

  private async analyzeTrace(id: string, limit: number): Promise<object> {
    const file = await readFile(this.files.get(id, 'trace').path)
    const data = z.object({ traceEvents: z.array(traceEvent), incomplete: z.boolean() })
      .parse(JSON.parse(gunzipSync(file, { maxOutputLength: maxProfile + 4096 }).toString()))
    const groups = new Map<string, { name: string; count: number; totalMs: number; maxMs: number }>()
    for (const event of data.traceEvents) {
      if (event.ph !== 'X' || event.dur === undefined) continue
      const row = groups.get(event.name) ?? { name: event.name, count: 0, totalMs: 0, maxMs: 0 }
      const duration = event.dur / 1000
      row.count++; row.totalMs += duration; row.maxMs = Math.max(row.maxMs, duration)
      groups.set(row.name, row)
    }
    const rows = [...groups.values()]
    const sum = (pattern: RegExp): number => rows.filter(row => pattern.test(row.name)).reduce((total, row) => total + row.totalMs, 0)
    return { incomplete: data.incomplete, totalEvents: data.traceEvents.length,
      metrics: { scriptingMs: sum(/FunctionCall|EvaluateScript|RunMicrotasks/u), renderingMs: sum(/Layout|UpdateLayoutTree/u),
        paintingMs: sum(/^(Paint|RasterTask)$/u), longTaskGroups: rows.filter(row => row.name === 'RunTask' && row.maxMs >= 50) },
      events: rows.sort((a, b) => b.totalMs - a.totalMs).slice(0, limit) }
  }

  private async analyzeCpu(id: string, limit: number): Promise<object> {
    const data = cpuProfile.parse(JSON.parse(await readFile(this.files.get(id, 'cpu').path, 'utf8')))
    const totals = new Map<number, number>()
    for (const [index, callId] of (data.samples ?? []).entries()) {
      totals.set(callId, (totals.get(callId) ?? 0) + (data.timeDeltas?.[index] ?? 0))
    }
    return { durationMs: (data.endTime - data.startTime) / 1000,
      functions: (data.nodes ?? []).map(({ id: nodeId, callFrame }) =>
        ({ name: callFrame.functionName, url: callFrame.url, line: callFrame.lineNumber + 1, selfMs: (totals.get(nodeId) ?? 0) / 1000 }))
        .sort((a, b) => b.selfMs - a.selfMs).slice(0, limit) }
  }

  private async heap(id: string): Promise<z.infer<typeof heapProfile>> {
    const compressed = await readFile(this.files.get(id, 'heap').path)
    return heapProfile.parse(JSON.parse(gunzipSync(compressed, { maxOutputLength: maxProfile }).toString()))
  }
}

type Heap = z.infer<typeof heapProfile>
interface HeapNode { readonly id: number; readonly name: string; readonly type: string; readonly bytes: number }
const byBytes = (a: { bytes: number }, b: { bytes: number }): number => b.bytes - a.bytes

function inspectHeap(heap: Heap) {
  const { node_fields: fields, node_types: types, edge_fields: edgeFields, edge_types: edgeTypes } = heap.snapshot.meta
  const field = (name: string): number => fields.indexOf(name)
  const edge = (name: string): number => edgeFields.indexOf(name)
  const typeNames = types[field('type')]
  const edgeNames = edgeTypes[edge('type')]
  if (!Array.isArray(typeNames) || !Array.isArray(edgeNames) || fields.length === 0 || edgeFields.length === 0) {
    throw new Error('Unexpected Chromium heap format.')
  }
  const { nodes, strings, edges } = heap
  const node = (offset: number): HeapNode => ({ id: nodes[offset + field('id')] ?? -1,
    name: strings[nodes[offset + field('name')] ?? 0] ?? '',
    type: typeNames[nodes[offset + field('type')] ?? 0] ?? '', bytes: nodes[offset + field('self_size')] ?? 0 })
  return { node, fields, edgeFields, edgeNames, edge, field, nodes, strings, edges }
}

function* heapNodes(heap: Heap): Generator<HeapNode> {
  const { node, fields, nodes } = inspectHeap(heap)
  for (let offset = 0; offset < nodes.length; offset += fields.length) yield node(offset)
}

function classSummary(heap: Heap): { name: string; count: number; bytes: number }[] {
  const classes = new Map<string, { name: string; count: number; bytes: number }>()
  for (const node of heapNodes(heap)) {
    const name = node.type === 'object' || node.type === 'closure' || node.type === 'native' ? node.name : `(${node.type})`
    const entry = classes.get(name) ?? { name, count: 0, bytes: 0 }
    entry.count++; entry.bytes += node.bytes; classes.set(name, entry)
  }
  return [...classes.values()].sort(byBytes)
}

function inspectHeapObject(heap: Heap, id: number, limit: number): object {
  const { node, fields, edgeFields, edgeNames, edge, field, nodes, strings, edges } = inspectHeap(heap)
  let target = -1
  for (let offset = 0; offset < nodes.length; offset += fields.length) {
    if (nodes[offset + field('id')] === id) { target = offset; break }
  }
  if (target < 0) throw new Error('Use heap.query to find an object ID from this snapshot.')
  const references: { name: string; node: HeapNode }[] = []
  const retainers: { name: string; node: HeapNode }[] = []
  let cursor = 0; let truncated = false
  for (let offset = 0; offset < nodes.length; offset += fields.length) {
    const count = nodes[offset + field('edge_count')] ?? 0
    for (let n = 0; n < count; n++, cursor += edgeFields.length) {
      const to = edges[cursor + edge('to_node')] ?? -1
      if (offset !== target && to !== target) continue
      const list = offset === target ? references : retainers
      if (list.length >= limit) { truncated = true; continue }
      const edgeKind = edgeNames[edges[cursor + edge('type')] ?? 0]
      const index = edges[cursor + edge('name_or_index')] ?? 0
      list.push({ name: edgeKind === 'element' || edgeKind === 'hidden' ? String(index) : strings[index] ?? '',
        node: node(offset === target ? to : offset) })
    }
  }
  return { node: node(target), references, retainers, truncated }
}
