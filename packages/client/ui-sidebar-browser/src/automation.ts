/** Shared tool vocabulary for the Desktop Host and the Electron browser controller. */
import { z } from 'zod'

const short = z.string().min(1).max(4096)
const selector = short.describe('A unique CSS selector from snapshot/find.')
const target = { selector }
const frame = { frameId: short.optional().describe('From frames. Omit for the main document.') }
const tabId = short.describe('Copy the exact tabId from tabs.open or tabs.list.')
const tab = { tabId: tabId.optional().describe('Copy the exact tabId from tabs.open or tabs.list. Omit to use the current conversation tab.') }
const limit = { limit: z.number().int().min(1).max(100).optional() }
const artifact = { fileId: short.describe('File ID returned by a capture or files.list.') }
const paths = z.array(short).min(1).max(8).describe('File paths authorized through the current session, up to 5 MiB total.')
const url = z.url().max(4096).describe('An HTTP(S) URL. Serve HTML files on localhost or use preview to display a file.')
const values = z.array(short).min(1).max(100).describe('Values of HTML select options.')
const text = z.string().max(16_384)

/** Zod keeps every declared agent operation aligned with dispatch validation. */
export const browserActions = {
  open: z.strictObject({ action: z.literal('open'), ...tab, url }),
  'tabs.list': z.strictObject({ action: z.literal('tabs.list') }),
  'tabs.open': z.strictObject({ action: z.literal('tabs.open'), url: url.optional(), focus: z.boolean().optional() }),
  'tabs.focus': z.strictObject({ action: z.literal('tabs.focus'), tabId }),
  'tabs.close': z.strictObject({ action: z.literal('tabs.close'), tabId }),
  preview: z.strictObject({ action: z.literal('preview'), path: short }),
  navigate: z.strictObject({ action: z.literal('navigate'), ...tab, url }),
  back: z.strictObject({ action: z.literal('back'), ...tab }),
  forward: z.strictObject({ action: z.literal('forward'), ...tab }),
  reload: z.strictObject({ action: z.literal('reload'), ...tab }),
  stop: z.strictObject({ action: z.literal('stop'), ...tab }),
  frames: z.strictObject({ action: z.literal('frames'), ...tab }),
  snapshot: z.strictObject({ action: z.literal('snapshot'), ...tab, ...frame, selector: selector.optional(),
    depth: z.number().int().min(1).max(20).optional(), boxes: z.boolean().optional() }),
  find: z.strictObject({ action: z.literal('find'), ...tab, ...frame, text: short, ...limit }),
  evaluate: z.strictObject({ action: z.literal('evaluate'), ...tab, ...frame, selector: selector.optional(),
    script: text.describe('JavaScript in the tab/frame only. With selector, provide a function taking the DOM element.') }),
  click: z.strictObject({ action: z.literal('click'), ...tab, ...frame, ...target,
    button: z.enum(['left', 'middle', 'right']).optional(), count: z.number().int().min(1).max(2).optional(),
    modifiers: z.array(z.enum(['Alt', 'Control', 'Meta', 'Shift'])).max(4).optional() }),
  hover: z.strictObject({ action: z.literal('hover'), ...tab, ...frame, ...target }),
  drag: z.strictObject({ action: z.literal('drag'), ...tab, ...frame, from: selector, to: selector }),
  fill: z.strictObject({ action: z.literal('fill'), ...tab, ...frame, ...target, text }),
  fill_form: z.strictObject({ action: z.literal('fill_form'), ...tab, ...frame, fields: z.array(z.strictObject({
    selector, text: text.optional(), values: values.optional(), checked: z.boolean().optional(),
  })).min(1).max(100).describe('Each field has a selector plus exactly one of text, values, or checked.') }),
  select: z.strictObject({ action: z.literal('select'), ...tab, ...frame, ...target, values }),
  check: z.strictObject({ action: z.literal('check'), ...tab, ...frame, ...target, checked: z.boolean() }),
  press: z.strictObject({ action: z.literal('press'), ...tab, ...frame, selector: selector.optional(),
    key: short.describe('A key or chord, such as Enter, ArrowDown, Control+A, or Meta+A.') }),
  scroll: z.strictObject({ action: z.literal('scroll'), ...tab, ...frame, selector: selector.optional(),
    deltaX: z.number().int().min(-10_000).max(10_000).optional(), deltaY: z.number().int().min(-10_000).max(10_000) }),
  wait: z.strictObject({ action: z.literal('wait'), ...tab, ...frame, selector: selector.optional(),
    condition: z.enum(['load', 'text', 'textGone', 'visible', 'hidden']), text: short.optional(),
    timeoutMs: z.number().int().min(100).max(15_000).optional() }),
  screenshot: z.strictObject({ action: z.literal('screenshot'), ...tab, ...frame, selector: selector.optional(), fullPage: z.boolean().optional(),
    format: z.enum(['png', 'jpeg', 'webp']).optional(), quality: z.number().int().min(1).max(100).optional(),
    maxWidth: z.number().int().min(100).max(4000).optional() }),
  dialog: z.strictObject({ action: z.literal('dialog'), ...tab, response: z.enum(['get', 'accept', 'dismiss']),
    promptText: text.optional() }),
  'files.upload': z.strictObject({ action: z.literal('files.upload'), ...tab, ...frame, ...target, paths }),
  'files.drop': z.strictObject({ action: z.literal('files.drop'), ...tab, ...frame, ...target, paths }),
  'files.list': z.strictObject({ action: z.literal('files.list'), ...tab }),
  'files.get': z.strictObject({ action: z.literal('files.get'), ...tab, ...artifact }),
  console: z.strictObject({ action: z.literal('console'), ...tab, ...limit,
    level: z.enum(['debug', 'info', 'warning', 'error']).optional() }),
  'network.list': z.strictObject({ action: z.literal('network.list'), ...tab, ...limit, urlContains: short.optional(),
    resourceType: short.optional() }),
  'network.get': z.strictObject({ action: z.literal('network.get'), ...tab, requestId: short.describe('Copy a request id from network.list.'),
    includeBody: z.boolean().optional(), maxBodyChars: z.number().int().min(1).max(20_000).optional() }),
  'trace.start': z.strictObject({ action: z.literal('trace.start'), ...tab,
    durationMs: z.number().int().min(1000).max(30_000).optional() }),
  'trace.stop': z.strictObject({ action: z.literal('trace.stop'), ...tab }),
  'trace.analyze': z.strictObject({ action: z.literal('trace.analyze'), ...tab, ...artifact, ...limit }),
  'cpu.start': z.strictObject({ action: z.literal('cpu.start'), ...tab }),
  'cpu.stop': z.strictObject({ action: z.literal('cpu.stop'), ...tab }),
  'cpu.analyze': z.strictObject({ action: z.literal('cpu.analyze'), ...tab, ...artifact, ...limit }),
  'heap.snapshot': z.strictObject({ action: z.literal('heap.snapshot'), ...tab }),
  'heap.summary': z.strictObject({ action: z.literal('heap.summary'), ...tab, ...artifact, ...limit }),
  'heap.query': z.strictObject({ action: z.literal('heap.query'), ...tab, ...artifact, ...limit, name: short.optional() }),
  'heap.object': z.strictObject({ action: z.literal('heap.object'), ...tab, ...artifact, ...limit,
    objectId: z.number().int().nonnegative() }),
  'heap.compare': z.strictObject({ action: z.literal('heap.compare'), ...tab, ...limit, before: short, after: short }),
  lighthouse: z.strictObject({ action: z.literal('lighthouse'), ...tab }),
}

/** The object shape returned by the Desktop operation validator. */
export type BrowserAction = z.infer<(typeof browserActions)[keyof typeof browserActions]>

/**
 * Validate one agent action and reject parameters that belong to a different operation.
 * @param value - raw tool arguments.
 * @returns the validated discriminated action.
 */
export function parseBrowserAction(value: unknown): BrowserAction {
  const { action } = z.object({ action: z.string() }).parse(value)
  if (!Object.hasOwn(browserActions, action)) throw new Error(`Unknown browser action: ${action}`)
  return browserActions[action as keyof typeof browserActions].parse(value)
}

/**
 * Advertise the full catalog using a flat tool schema compatible with model function calls.
 * @returns JSON Schema with the owning operations listed for each argument.
 */
export function browserToolSchema(): Record<string, unknown> {
  const fields: Record<string, { schema: Record<string, unknown>; actions: string[] }> = {}
  for (const [action, schema] of Object.entries(browserActions)) {
    const json = z.toJSONSchema(schema)
    for (const [key, property] of Object.entries(json.properties ?? {})) {
      if (key === 'action' || typeof property === 'boolean') continue
      fields[key] ??= { schema: key === 'text' ? { type: 'string', maxLength: 16_384 } : property, actions: [] }
      fields[key].actions.push(action)
    }
  }
  const properties = Object.fromEntries(Object.entries(fields).map(([key, { schema, actions }]) => [
    key, { ...schema, description: [schema.description, actions.length < 20 ? `Actions: ${actions.join(', ')}.` : undefined].filter(Boolean).join(' ') },
  ]))
  return { type: 'object', additionalProperties: false, required: ['action'],
    properties: { ...properties, action: { type: 'string', enum: Object.keys(browserActions) } } }
}
