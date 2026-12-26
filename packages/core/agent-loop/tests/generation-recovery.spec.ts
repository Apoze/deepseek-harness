import { describe, expect, it } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import AgentRegistry from '@deepseek-ai/dsh-agent'
import AgentLoop from '@deepseek-ai/dsh-agent-loop'
import SessionProjectionRegistry from '@deepseek-ai/dsh-session-projection'
import LlmRuntime, { createUserMessage, IMAGE_OFFLOAD_REQUIRED_CODE, LlmError } from '@deepseek-ai/dsh-llm'
import type { GenerateOptions, LlmFailure, LlmRequestInspection } from '@deepseek-ai/dsh-llm'
import { SessionId } from '@deepseek-ai/dsh-session'
import SessionStore from '@deepseek-ai/dsh-session-store'
import PersistedSessionDataService from '@deepseek-ai/dsh-session-data-persisted'
import SystemPrompt from '@deepseek-ai/dsh-system-prompt'
import ToolRuntime from '@deepseek-ai/dsh-tools'
import { defineContentToolFixture } from '@deepseek-ai/dsh-tool-testkit'
import * as NativeToolExecutor from '@deepseek-ai/dsh-tool-registry-native'
import { MockAdapter, maxTokensResponse, textResponse, toolCallResponse } from './mock-adapter.ts'

async function harness(adapter: MockAdapter) {
  const ctx = new Context()
  for (const plugin of [
    LlmRuntime, SessionStore, PersistedSessionDataService, SessionProjectionRegistry, SystemPrompt, ToolRuntime, AgentRegistry,
  ]) {
    await ctx.plugin(plugin)
  }
  await ctx.plugin(NativeToolExecutor)
  await ctx.plugin(AgentLoop, {})
  const prepare = adapter.prepareCall.bind(adapter)
  adapter.prepareCall = async (...args) => ({
    ...await prepare(...args),
    inspect: async () => ({
      instanceId: 'test', inputTokens: 10, contextWindow: 100000,
      thinkingTokens: 0, thinkingClosureTokens: 0, maxOutputTokens: 1000,
      contentReserve: 1000, safetyMargin: 100, compactionThreshold: 0.7,
    }),
  })
  ctx.llm.registerAdapter(['mock'], adapter)
  return ctx
}

describe('generation recovery before tool execution', () => {
  it('restores compacted runtime instructions before reinspecting and streaming the same step', async () => {
    const adapter = new MockAdapter([textResponse('done')])
    const ctx = await harness(adapter)
    try {
      const instruction = 'Delivery key: current-key. Preserve this instruction verbatim.'
      ctx.systemPrompt.context({ name: 'delivery', order: 0, text: instruction })
      let admissions = 0
      ctx.on('agent/request-prepared', async ({ agent, request }, next) => {
        admissions += 1
        const texts = request.messages.flatMap(message => message.content)
          .flatMap(block => block.type === 'text' ? [block.text] : [])
        expect(texts.some(text => text.includes(instruction))).toBe(true)
        if (admissions !== 1) return next()
        const context = agent.session.snapshotEvents().find(event => event.type === 'user/message'
          && event.data.source.kind === 'runtime-context')
        if (context?.type !== 'user/message') throw new Error('Missing context snapshot')
        agent.session.append('user/message', createUserMessage({
          content: [{ type: 'text', text: 'Compacted summary without the exact delivery key.' }],
          source: { kind: 'user' },
        }), {
          surfaceOp: { op: 'replace', startSeq: context.seq, endSeq: context.seq },
          sourceEventSeqs: [context.seq],
        })
        await next()
        return { kind: 'retry' }
      })
      const { agent } = await ctx.agents.create({
        sessionId: SessionId('compacted-admission'), agentOptions: { provider: 'mock', model: 'mock' },
      })
      agent.followup(createUserMessage({ content: [{ type: 'text', text: 'build' }], source: { kind: 'user' } }))
      await agent.whenIdle()
      expect(admissions).toBe(2)
      expect(adapter.requests).toHaveLength(1)
      expect(adapter.requests[0]?.messages.flatMap(message => message.content)
        .some(block => block.type === 'text' && block.text.includes(instruction))).toBe(true)
      const snapshots = agent.session.snapshotEvents().filter(event => event.type === 'user/message'
        && event.data.source.kind === 'runtime-context')
      expect(snapshots).toHaveLength(2)
      expect(agent.session.snapshotEvents().filter(event => event.type === 'turn/end').at(-1)?.data)
        .toMatchObject({ reason: { kind: 'completed' } })
    } finally { await ctx.fiber.dispose() }
  })

  it('retains the failed batch only as an attempt and does not repeat a preceding tool', async () => {
    const interrupted = toolCallResponse('never-run', 'echo', { text: 'partial' })
    interrupted[interrupted.length - 1] = { type: 'finish', reason: { kind: 'max-tokens' } }
    const adapter = new MockAdapter([toolCallResponse('first','echo',{ text:'first' }), interrupted, toolCallResponse('second','echo',{ text:'second' }),textResponse('done')])
    const ctx = await harness(adapter)
    try {
      const executed: string[] = []
      ctx.tools.register(defineContentToolFixture({ name:'echo',description:'echo',parameters:{ text:{ type:'string' } },async execute(args) { executed.push(String(args.text)); return [{ type:'text',text:'recorded' }] } }))
      ctx.on('agent/response-incomplete', async ({ agent,attemptSeq }) => {
        expect(agent.session.snapshotEvents().find(e=>e.seq===attemptSeq)?.type).toBe('assistant/attempt')
        return { kind:'retry',context:createUserMessage({ content:[{ type:'text',text:'Continue with a smaller operation.' }],source:{ kind:'user' } }) }
      })
      const { agent } = await ctx.agents.create({
        sessionId: SessionId('recover-batch'), agentOptions: { provider: 'mock', model: 'mock' },
      })
      agent.followup(createUserMessage({ content:[{ type:'text',text:'write' }],source:{ kind:'user' } }))
      await agent.whenIdle()
      expect(executed).toEqual(['first','second'])
      const events = agent.session.snapshotEvents()
      expect(events.filter(e=>e.type==='assistant/attempt')).toHaveLength(1)
      expect(events.filter(e=>e.type==='agent/generation-recovery')).toHaveLength(1)
      expect(events.filter(e=>e.type==='turn/end').at(-1)?.data).toMatchObject({ reason:{ kind:'completed' } })
      expect(adapter.requests[2]?.messages.flatMap(m=>m.content).some(b=>b.type==='tool-call'&&b.id==='never-run')).toBe(false)
    } finally { await ctx.fiber.dispose() }
  })
  it('leaves an unrecovered limit explicit without retaining broken conversation text', async () => {
    const ctx = await harness(new MockAdapter([maxTokensResponse('<tool_call>broken')]))
    try {
      const { agent } = await ctx.agents.create({
        sessionId: SessionId('unrecovered'), agentOptions: { provider: 'mock', model: 'mock' },
      })
      agent.followup(createUserMessage({ content:[{ type:'text',text:'write' }],source:{ kind:'user' } }))
      await agent.whenIdle()
      const events = agent.session.snapshotEvents()
      expect(events.filter(e=>e.type==='assistant/message')).toHaveLength(0)
      expect(events.filter(e=>e.type==='assistant/attempt')).toHaveLength(1)
      expect(events.filter(e=>e.type==='turn/end').at(-1)?.data).toMatchObject({ reason:{ kind:'max-tokens' } })
    } finally { await ctx.fiber.dispose() }
  })
  it('cancellation during recovery prevents another generation', async () => {
    const adapter = new MockAdapter([maxTokensResponse('partial'),textResponse('must not run')])
    const ctx = await harness(adapter)
    try {
      ctx.on('agent/response-incomplete', async ({ agent }) => { agent.cancel({ kind:'user' }); return { kind:'retry' } })
      const { agent } = await ctx.agents.create({
        sessionId: SessionId('cancel-recovery'), agentOptions: { provider: 'mock', model: 'mock' },
      })
      agent.followup(createUserMessage({ content:[{ type:'text',text:'write' }],source:{ kind:'user' } }))
      await agent.whenIdle()
      expect(adapter.requests).toHaveLength(1)
      expect(agent.session.snapshotEvents().filter(e=>e.type==='turn/end').at(-1)?.data).toMatchObject({ reason:{ kind:'aborted' } })
    } finally { await ctx.fiber.dispose() }
  })

  it('routes prepared inspection failures through agent/request-finish and retries with a fresh prepared call', async () => {
    const adapter = new MockAdapter([textResponse('recovered')])
    const ctx = new Context()
    for (const plugin of [
      LlmRuntime, SessionStore, PersistedSessionDataService, SessionProjectionRegistry, SystemPrompt, ToolRuntime, AgentRegistry,
    ]) {
      await ctx.plugin(plugin)
    }
    await ctx.plugin(NativeToolExecutor)
    await ctx.plugin(AgentLoop, {})
    let prepareCalls = 0
    let inspections = 0
    const prepare = adapter.prepareCall.bind(adapter)
    const okInspection: LlmRequestInspection = {
      instanceId: 'test', inputTokens: 10, contextWindow: 100000,
      thinkingTokens: 0, thinkingClosureTokens: 0, maxOutputTokens: 1000,
      contentReserve: 1000, safetyMargin: 100, compactionThreshold: 0.7,
    }
    adapter.prepareCall = async (...args) => {
      prepareCalls += 1
      return {
        ...await prepare(...args),
        inspect: async (_options: GenerateOptions) => {
          inspections += 1
          if (inspections === 1) {
            throw new LlmError('images exceed budget', IMAGE_OFFLOAD_REQUIRED_CODE, { offloadImages: 10 })
          }
          if (inspections === 2) {
            const foreign = Object.assign(new Error('foreign offload error'), {
              code: IMAGE_OFFLOAD_REQUIRED_CODE,
              failure: {
                message: 'foreign offload error',
                code: IMAGE_OFFLOAD_REQUIRED_CODE,
                offloadImages: 5,
              },
            })
            throw foreign
          }
          return okInspection
        },
      }
    }
    ctx.llm.registerAdapter(['mock'], adapter)
    try {
      const seen: LlmFailure[] = []
      ctx.on('agent/request-finish', async ({ reason }, next) => {
        if (reason.kind !== 'error') return next()
        seen.push(reason.failure)
        return { kind: 'retry' }
      })
      const { agent } = await ctx.agents.create({
        sessionId: SessionId('inspect-error-retry'), agentOptions: { provider: 'mock', model: 'mock' },
      })
      agent.followup(createUserMessage({ content: [{ type: 'text', text: 'go' }], source: { kind: 'user' } }))
      await agent.whenIdle()
      expect(prepareCalls).toBe(3)
      expect(inspections).toBe(3)
      expect(seen).toEqual([
        expect.objectContaining({ code: IMAGE_OFFLOAD_REQUIRED_CODE, offloadImages: 10 }),
        expect.objectContaining({ code: IMAGE_OFFLOAD_REQUIRED_CODE, offloadImages: 5 }),
      ])
      expect(adapter.requests).toHaveLength(1)
      const events = agent.session.snapshotEvents()
      expect(events.filter(e => e.type === 'llm/request-inspected')).toHaveLength(1)
      expect(events.filter(e => e.type === 'assistant/attempt')).toHaveLength(2)
      expect(events.filter(e => e.type === 'turn/end').at(-1)?.data).toMatchObject({ reason: { kind: 'completed' } })
    } finally { await ctx.fiber.dispose() }
  })

  it('lets cancellation win over a retry returned during prepared inspection recovery and keeps unhandled failures terminal', async () => {
    const adapter = new MockAdapter([textResponse('unused')])
    const ctx = new Context()
    for (const plugin of [
      LlmRuntime, SessionStore, PersistedSessionDataService, SessionProjectionRegistry, SystemPrompt, ToolRuntime, AgentRegistry,
    ]) {
      await ctx.plugin(plugin)
    }
    await ctx.plugin(NativeToolExecutor)
    await ctx.plugin(AgentLoop, {})
    const prepare = adapter.prepareCall.bind(adapter)
    let inspections = 0
    adapter.prepareCall = async (...args) => ({
      ...await prepare(...args),
      inspect: async () => {
        inspections += 1
        throw new LlmError('images exceed budget', IMAGE_OFFLOAD_REQUIRED_CODE, { offloadImages: 10 })
      },
    })
    ctx.llm.registerAdapter(['mock'], adapter)
    try {
      const { agent: unhandled } = await ctx.agents.create({
        sessionId: SessionId('inspect-error-unhandled'), agentOptions: { provider: 'mock', model: 'mock' },
      })
      unhandled.followup(createUserMessage({ content: [{ type: 'text', text: 'go' }], source: { kind: 'user' } }))
      await unhandled.whenIdle()
      expect(inspections).toBe(1)
      expect(unhandled.session.snapshotEvents().filter(e => e.type === 'turn/end').at(-1)?.data).toMatchObject({
        reason: { kind: 'error', error: { code: IMAGE_OFFLOAD_REQUIRED_CODE, offloadImages: 10 } },
      })

      ctx.on('agent/request-finish', async ({ agent: subject, reason }, next) => {
        if (reason.kind !== 'error') return next()
        subject.cancel({ kind: 'user' })
        return { kind: 'retry' }
      })
      const { agent: cancelled } = await ctx.agents.create({
        sessionId: SessionId('inspect-error-cancel'), agentOptions: { provider: 'mock', model: 'mock' },
      })
      cancelled.followup(createUserMessage({ content: [{ type: 'text', text: 'go' }], source: { kind: 'user' } }))
      await cancelled.whenIdle()
      expect(inspections).toBe(2)
      expect(adapter.requests).toHaveLength(0)
      expect(cancelled.session.snapshotEvents().filter(e => e.type === 'turn/end').at(-1)?.data).toMatchObject({
        reason: { kind: 'aborted', reason: { kind: 'user' } },
      })
    } finally { await ctx.fiber.dispose() }
  })

  it('settles invalid_model_output exactly once and preserves maxTokens across inspect and stream', async () => {
    const invalid: import('@deepseek-ai/dsh-llm').StreamChunk[] = [
      { type: 'finish', reason: { kind: 'error', failure: { code: 'invalid_model_output', message: 'bad tool batch' } } },
    ]
    const adapter = new MockAdapter([invalid, textResponse('recovered')])
    const ctx = await harness(adapter)
    const inspectedMaxTokens: Array<number | undefined> = []
    const basePrepare = adapter.prepareCall.bind(adapter)
    adapter.prepareCall = async (...args) => {
      const call = await basePrepare(...args)
      return {
        ...call,
        model: { ...call.model, context: { contextWindow: 100000 } },
        inspect: async (options: GenerateOptions) => {
          inspectedMaxTokens.push(options.maxTokens)
          return {
            instanceId: 'test', inputTokens: 10, contextWindow: 100000,
            thinkingTokens: 0, thinkingClosureTokens: 0, maxOutputTokens: 1000,
            contentReserve: 1000, safetyMargin: 100, compactionThreshold: 0.7,
          }
        },
      }
    }
    try {
      ctx.on('agent/response-incomplete', async ({ agent, attemptSeq }) => {
        expect(agent.session.snapshotEvents().find(e => e.seq === attemptSeq)?.type).toBe('assistant/attempt')
        return { kind: 'retry', context: createUserMessage({ content: [{ type: 'text', text: 'Retry valid tool call.' }], source: { kind: 'user' } }) }
      })
      const { agent } = await ctx.agents.create({
        sessionId: SessionId('invalid-output-single-attempt'),
        agentOptions: { provider: 'mock', model: 'mock', maxTokens: 100000 },
      })
      agent.followup(createUserMessage({ content: [{ type: 'text', text: 'go' }], source: { kind: 'user' } }))
      await agent.whenIdle()
      const events = agent.session.snapshotEvents()
      expect(events.filter(e => e.type === 'assistant/attempt')).toHaveLength(1)
      expect(events.filter(e => e.type === 'agent/generation-recovery')).toHaveLength(1)
      expect(inspectedMaxTokens).toEqual([100000, 100000])
      expect(adapter.requests.map(r => r.maxTokens)).toEqual([100000, 100000])
    } finally { await ctx.fiber.dispose() }
  })
})
