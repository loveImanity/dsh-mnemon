import { Context } from '@deepseek-ai/cordis'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { apply, inject, provide, type MnemonConfig } from '../src/host/plugin.ts'
import type { MemoryTaskExtractionRequest as ExtractRequest, MemoryTaskModelRoute as Model } from '../src/sdk/index.ts'

// The test double supplies the installed 0.2.2-rc.5 prepared-call and chunk
// contract; the repo's older dev fixture is not an alternative call path.

const stop = { type: 'finish', reason: { kind: 'stop' } }
const text = { type: 'text-delta', index: 0, text: '{"decisions":[]}' }
const request = (overrides: Partial<ExtractRequest> = {}): ExtractRequest => ({
  task: 'membridge-extraction', instruction: 'Extract supported facts.', input: 'One supplied evidence line.',
  signal: new AbortController().signal, ...overrides,
})

function preparedProvider() {
  let main = { provider: 'shared', model: 'default' }
  let session = { provider: 'shared', model: 'conversation-A', reasoningEffort: 'high' }
  let cwd = 'F:/fixture-workspace'
  let maxTokens = 200_000
  const prior = [{ type: 'user/message', data: { text: 'Never include old conversation history' } }]
  const append = vi.fn((type: string, data: typeof prior[number]['data']) => { prior.push({ type, data }) })
  const snapshotEvents = vi.fn(() => prior)
  const send = vi.fn()
  const createAgent = vi.fn(() => { throw new Error('must not create an Agent') })
  const stream = vi.fn(async function* (_options: Record<string, unknown>): AsyncGenerator<unknown> { yield text; yield stop })
  const prepareCall = vi.fn(async (route: Record<string, unknown>, _signal?: AbortSignal) => ({
    // Any caller that streams the original route instead of prepared.config loses this control.
    config: Object.freeze({ temperature: 0.1, ...route }), retryPolicy: {}, adapterDefaults: {}, stream,
  }))
  const listModels = vi.fn(async (provider: string) => provider === 'shared'
    ? [{ provider, id: 'default', name: 'Default', inputModalities: ['text'] }]
    : [{ provider, id: 'selected', name: 'Selected', description: 'Fixture model' }])
  const listProviders = vi.fn(() => [{ id: 'shared', name: 'Shared' }, { id: 'other', name: 'Other' }])
  const provide = (root: Context) => {
    root.provide('tools', { register: () => () => undefined })
    root.provide('commands', { register: () => undefined })
    root.provide('settings', { writable: false, configure: () => () => undefined, describe: () => [] })
    root.provide('agents', {
      get: (id: string) => id === 'private-session' ? {
        session: { header: { cwd }, requestHeader: () => ({ config: session }), snapshotEvents, append },
        options: { provider: 'shared', model: 'old', maxTokens },
        inject: send, steer: send, followup: send,
      } : undefined,
      roots: () => [], create: createAgent,
    })
    root.provide('subagents', { list: () => [], start: createAgent })
    root.provide('agentDefaultModel', { currentSelection: () => main })
    root.provide('llm', { listProviders, listModels, prepareCall })
  }
  return {
    provide, stream, prepareCall, listModels, listProviders, createAgent, prior, snapshotEvents, append, send,
    setDefault: (provider: string, model: string) => { main = { provider, model } },
    setConversation: (model: string) => { session = { ...session, model } },
    setSessionWorkspace: (directory: string) => { cwd = directory },
    setSessionMaxTokens: (value: number) => { maxTokens = value },
  }
}

const cleanup: Array<() => Promise<unknown>> = []
afterEach(async () => {
  for (const close of cleanup.splice(0).reverse()) await close()
})

async function host(config: MnemonConfig = {}, provider = preparedProvider()) {
  const dir = await mkdtemp(join(tmpdir(), 'mnemon-task-model-'))
  cleanup.push(() => rm(dir, { recursive: true, force: true }))
  const root = new Context()
  cleanup.push(() => root.fiber.dispose())
  provider.provide(root)
  const fiber = root.plugin({ inject, provide, apply: ctx => apply(ctx, {
    cliPath: 'unused-fixture', dataDir: dir, storageScope: 'custom',
    skills: { dshHome: dir, agentsHome: dir }, ...config,
  }) })
  await fiber.await()
  const service = root.get('mnemonMemory')
  expect(service?.installContributions).toBeTypeOf('function')
  const models = service?.taskModelsV1
  expect(models, 'the experimental Mnemon Host publishes taskModelsV1').toBeDefined()
  return { provider, models: models!, service }
}

it('publishes the local history gate on the native Host service before RPC wiring', async () => {
  const { service } = await host()
  expect(service?.localHistoryV1?.admit).toBeTypeOf('function')
  expect(() => service!.localHistoryV1!.admit('untrusted relative path', 'read')).toThrow(/absolute workspace path/)
})

function respond(provider: ReturnType<typeof preparedProvider>, ...chunks: unknown[]) {
  provider.stream.mockImplementationOnce(async function* () { yield* chunks })
}

describe('Mnemon Host membridge task models', () => {
  it('reads the live DSH default for every unpinned call', async () => {
    const { provider, models } = await host()
    await expect(models.extract(request())).resolves.toEqual({ text: '{"decisions":[]}' })
    provider.setDefault('other', 'selected')
    await models.extract(request())
    expect(provider.prepareCall.mock.calls.map(([route]) => [route.provider, route.model])).toEqual([
      ['shared', 'default'], ['other', 'selected'],
    ])
    expect(provider.listModels).not.toHaveBeenCalled()
  })

  it('uses a fixed Mnemon route instead of the live conversation', async () => {
    const { provider, models } = await host({ taskAgentModel: { mode: 'fixed', provider: 'other', model: 'selected' } })
    await models.extract(request({ sessionId: 'private-session' }))
    expect(provider.prepareCall).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ provider: 'other', model: 'selected' }), expect.any(AbortSignal))
  })

  it('routes by the conversation without sending any session context, tools, or agent output', async () => {
    const { provider, models } = await host({ taskAgentModel: { mode: 'inherit', followConversation: true } })
    const req = request({ sessionId: 'private-session', workspacePath: 'F:/fixture-workspace' })
    await models.extract(req)
    provider.setConversation('conversation-B')
    await models.extract(req)
    expect(provider.prepareCall.mock.calls.map(([route]) => route)).toEqual([
      { provider: 'shared', model: 'conversation-A', reasoningEffort: 'high', maxTokens: expect.any(Number) },
      { provider: 'shared', model: 'conversation-B', reasoningEffort: 'high', maxTokens: expect.any(Number) },
    ])
    const [options] = provider.stream.mock.calls[0]!
    expect(options).toEqual({
      provider: 'shared', model: 'conversation-A', reasoningEffort: 'high', temperature: 0.1,
      maxTokens: expect.any(Number), signal: provider.prepareCall.mock.calls[0]![1], system: 'Extract supported facts.',
      messages: [{ role: 'user', content: [{ type: 'text', text: 'One supplied evidence line.' }] }], tools: [],
    })
    expect(options.maxTokens).toBeLessThan(200_000)
    expect(provider.createAgent).not.toHaveBeenCalled()
    expect(provider.snapshotEvents).not.toHaveBeenCalled()
    expect(provider.append).not.toHaveBeenCalled()
    expect(provider.send).not.toHaveBeenCalled()
    expect(provider.prior).toHaveLength(1)
  })

  it('projects the existing task-agent directory and suppresses connection details in diagnostics', async () => {
    const { provider, models } = await host()
    provider.listModels.mockRejectedValueOnce(new Error('https://secret-key@example.invalid/provider'))
    expect(await models.catalog({ sessionId: 'private-session' })).toEqual({
      effective: { provider: 'shared', model: 'default', source: 'dsh-default' },
      defaultSelection: { provider: 'shared', model: 'default' },
      session: { provider: 'shared', model: 'conversation-A' },
      inherited: { provider: 'shared', model: 'default', source: 'dsh-default' },
      groups: [{ id: 'other', name: 'Other', models: [{ id: 'selected', name: 'Selected', description: 'Fixture model' }] }],
      failures: [{ id: 'shared', name: 'Shared', message: 'model directory unavailable' }],
    })
    expect(provider.prepareCall).not.toHaveBeenCalled()
  })

  it('applies only the explicit provider/model when an advertised override is selected', async () => {
    const { provider, models } = await host({ taskAgentModel: { mode: 'inherit', followConversation: true } })
    const req = request({ sessionId: 'private-session', modelOverride: { provider: 'other', model: 'selected' } })
    await models.extract(req)
    expect(provider.prepareCall).toHaveBeenCalledExactlyOnceWith({ provider: 'other', model: 'selected', maxTokens: expect.any(Number) }, expect.any(AbortSignal))
    expect(provider.listModels.mock.calls).toEqual([['other'], ['other']])
  })

  it.each([
    ['extra connection field', { provider: 'other', model: 'selected', endpoint: 'https://example.invalid' }],
    ['extra symbols', { provider: 'other', model: 'selected', [Symbol('endpoint')]: 'https://example.invalid' }],
    ['missing model', { provider: 'other' }],
    ['blank provider', { provider: '   ', model: 'selected' }],
    ['endpoint in place of provider', { provider: 'https://example.invalid', model: 'selected' }],
    ['unknown provider', { provider: 'unregistered', model: 'selected' }],
    ['unadvertised override model', { provider: 'other', model: 'unknown' }],
  ])('rejects an override with %s instead of falling back', async (_description, override) => {
    const { provider, models } = await host()
    await expect(models.extract(request({ modelOverride: override as Model }))).rejects.toThrow(/model override/i)
    expect(provider.prepareCall).not.toHaveBeenCalled()
  })

  it('pins a live route for multiple extractions without catalog I/O or provider fallback', async () => {
    const { provider, models } = await host({ taskAgentModel: { mode: 'inherit', followConversation: true } })
    const pin = await models.resolve({ sessionId: 'private-session' })
    expect(pin).toEqual({ provider: 'shared', model: 'conversation-A' })
    expect(Object.isFrozen(pin)).toBe(true)
    provider.setConversation('conversation-B')
    for (let row = 0; row < 2; row++) await models.extract(request({ modelOverride: pin }))
    expect(provider.listModels).not.toHaveBeenCalled()
    expect(provider.prepareCall.mock.calls.map(([route]) => route)).toEqual([
      { provider: 'shared', model: 'conversation-A', reasoningEffort: 'high', maxTokens: expect.any(Number) },
      { provider: 'shared', model: 'conversation-A', reasoningEffort: 'high', maxTokens: expect.any(Number) },
    ])
  })

  it('refuses a user-pinned override once its model is no longer advertised', async () => {
    const { provider, models } = await host()
    const pin = await models.resolve({ modelOverride: { provider: 'other', model: 'selected' } })
    await models.extract(request({ modelOverride: pin }))
    provider.listModels.mockResolvedValueOnce([])
    await expect(models.extract(request({ modelOverride: pin }))).rejects.toThrow(/model override/i)
    expect(provider.prepareCall).toHaveBeenCalledTimes(1)
    expect(provider.listModels.mock.calls).toEqual([['other'], ['other'], ['other'], ['other']])
  })

  it('does not turn an explicit pin into a follow pin if its request changes during listing', async () => {
    const { provider, models } = await host()
    const options: { modelOverride?: Model } = { modelOverride: { provider: 'other', model: 'selected' } }
    const loading = Promise.withResolvers<void>()
    const listed = Promise.withResolvers<Awaited<ReturnType<typeof provider.listModels>>>()
    provider.listModels.mockImplementationOnce(() => { loading.resolve(); return listed.promise })
    const pending = models.resolve(options)
    await loading.promise
    delete options.modelOverride
    listed.resolve([{ provider: 'other', id: 'selected', name: 'Selected', description: 'Fixture model' }])
    const pin = await pending
    provider.listModels.mockResolvedValueOnce([])
    await expect(models.extract(request({ modelOverride: pin }))).rejects.toThrow(/model override/i)
    expect(provider.prepareCall).not.toHaveBeenCalled()
  })

  it('rejects a session from a different observable workspace before dispatch', async () => {
    const { provider, models } = await host({ taskAgentModel: { mode: 'inherit', followConversation: true } })
    provider.setSessionWorkspace('F:/different-workspace')
    await expect(models.extract(request({ sessionId: 'private-session', workspacePath: 'F:/fixture-workspace' }))).rejects.toThrow(/workspace.*match/i)
    expect(provider.prepareCall).not.toHaveBeenCalled()
  })

  it('rechecks the live workspace after model preparation, before dispatching evidence', async () => {
    const { provider, models } = await host({ taskAgentModel: { mode: 'inherit', followConversation: true } })
    provider.prepareCall.mockImplementationOnce(async route => {
      provider.setSessionWorkspace('F:/changed-during-prepare')
      return { config: { temperature: 0.1, ...route }, retryPolicy: {}, adapterDefaults: {}, stream: provider.stream }
    })
    await expect(models.extract(request({ sessionId: 'private-session', workspacePath: 'F:/fixture-workspace' }))).rejects.toThrow(/workspace.*match/i)
    expect(provider.prepareCall).toHaveBeenCalledOnce()
    expect(provider.stream).not.toHaveBeenCalled()
  })

  it('does not stream on a prepared provider that unregistered during preparation', async () => {
    const { provider, models } = await host()
    provider.prepareCall.mockImplementationOnce(async route => {
      provider.listProviders.mockReturnValue([{ id: 'other', name: 'Other' }])
      return { config: { temperature: 0.1, ...route }, retryPolicy: {}, adapterDefaults: {}, stream: provider.stream }
    })
    await expect(models.extract(request())).rejects.toThrow(/provider.*unavailable/i)
    expect(provider.stream).not.toHaveBeenCalled()
  })

  it('does not stream on an explicit model delisted by its still-registered provider during preparation', async () => {
    const { provider, models } = await host()
    provider.prepareCall.mockImplementationOnce(async route => {
      provider.listModels.mockResolvedValueOnce([])
      return { config: { temperature: 0.1, ...route }, retryPolicy: {}, adapterDefaults: {}, stream: provider.stream }
    })
    await expect(models.extract(request({ modelOverride: { provider: 'other', model: 'selected' } }))).rejects.toThrow(/model override/i)
    expect(provider.stream).not.toHaveBeenCalled()
  })

  it('awaits the trusted guard after preparation and never dispatches on rejection', async () => {
    const { provider, models } = await host()
    const deny = new Error('egress revoked')
    const beforeDispatch = vi.fn(async (signal: AbortSignal) => {
      expect(provider.prepareCall).toHaveBeenCalledOnce()
      expect(provider.stream).not.toHaveBeenCalled()
      expect(signal).toBe(provider.prepareCall.mock.calls[0]?.[1])
      throw deny
    })
    expect(models).toHaveProperty('supportsBeforeDispatch', true)
    await expect(models.extract({ ...request(), beforeDispatch } as ExtractRequest)).rejects.toBe(deny)
    expect(beforeDispatch).toHaveBeenCalledOnce()
    expect(provider.stream).not.toHaveBeenCalled()
  })

  it('rechecks the live route after an asynchronous trusted guard', async () => {
    const { provider, models } = await host()
    const beforeDispatch = async () => { await Promise.resolve(); provider.listProviders.mockReturnValue([]) }
    await expect(models.extract({ ...request(), beforeDispatch } as ExtractRequest)).rejects.toThrow(/provider.*unavailable/i)
    expect(provider.stream).not.toHaveBeenCalled()
  })

  it('does not stream if a trusted guard completes after the extraction deadline', async () => {
    const { provider, models } = await host()
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    const release = Promise.withResolvers<void>()
    const beforeDispatch = vi.fn((_signal: AbortSignal) => release.promise)
    try {
      const result = models.extract({ ...request(), beforeDispatch } as ExtractRequest).catch(error => error)
      await vi.advanceTimersByTimeAsync(60_000)
      expect(await result).toMatchObject({ message: 'model extraction timed out' })
      expect(beforeDispatch.mock.calls[0]?.[0].aborted).toBe(true)
      release.resolve()
      await vi.advanceTimersByTimeAsync(0)
      expect(provider.stream).not.toHaveBeenCalled()
    } finally { vi.useRealTimers() }
  })

  it('fails when no model is routed', async () => {
    const { provider, models } = await host()
    provider.setDefault('', '')
    await expect(models.extract(request())).rejects.toThrow(/no .*provider\/model/i)
    expect(provider.prepareCall).not.toHaveBeenCalled()
  })

  it('rejects a missing installed-contract prepareCall without falling back to another call path', async () => {
    const provider = preparedProvider()
    const provide = provider.provide
    provider.provide = root => { provide(root); Object.assign(root.get('llm')!, { prepareCall: undefined }) }
    const { models } = await host({}, provider)
    await expect(models.extract(request())).rejects.toThrow(/prepared .*unavailable/i)
    expect(provider.stream).not.toHaveBeenCalled()
  })

  it.each([
    ['unsupported task', { task: 'anything-else' }, /unsupported .*task/i],
    ['oversized UTF-8 evidence', { input: '密'.repeat(100_000) }, /input limit/i],
    ['oversized instruction', { instruction: 'x'.repeat(262_145) }, /input limit/i],
    ['non-string input', { input: { content: 'Next message' } }, /text/i],
  ])('rejects %s before dispatch', async (_description, fields, reason) => {
    const { provider, models } = await host()
    await expect(models.extract(request(fields as Partial<ExtractRequest>))).rejects.toThrow(reason)
    expect(provider.prepareCall).not.toHaveBeenCalled()
  })

  it('returns raw final text, ignores reasoning, and copies only observed usage counters', async () => {
    const { provider, models } = await host()
    respond(provider,
      { type: 'reasoning-delta', index: 0, text: 'Do not return reasoning' },
      { type: 'block-start', index: 1, blockType: 'text' },
      { type: 'text-delta', index: 1, text: 'prefix' },
      { type: 'block-end', index: 1, block: { type: 'text', text: ' raw\n' } },
      { type: 'text-delta', index: 2, text: 'tail ' },
      { type: 'usage', usage: { inputTokens: 45, outputTokens: 7, cacheReadTokens: 20 } }, stop,
    )
    await expect(models.extract(request())).resolves.toEqual({ text: ' raw\ntail ', usage: { inputTokens: 45, outputTokens: 7 } })
    expect(provider.prepareCall).toHaveBeenCalledTimes(1)
    expect(provider.stream).toHaveBeenCalledTimes(1)
  })

  it.each([
    ['EOF with no finish', [text], /missing .*finish/i],
    ['output after stop', [text, stop, text], /after .*finish/i],
    ['duplicate stop', [text, stop, stop], /after .*finish/i],
    ['max tokens', [text, { type: 'finish', reason: { kind: 'max-tokens' } }], /max-tokens/i],
    ['provider interruption', [text, { type: 'finish', reason: { kind: 'aborted', failure: { code: 'ABORTED', message: 'cancelled' } } }], /aborted/i],
    ['tool call finish', [text, { type: 'finish', reason: { kind: 'tool-calls' } }], /tool-calls/i],
    ['unknown finish', [text, { type: 'finish', reason: { kind: 'ignored' } }], /abnormal .*finish/i],
    ['tool block start', [text, { type: 'block-start', index: 1, blockType: 'tool-call' }, stop], /unsupported .*block/i],
    ['tool delta', [text, { type: 'tool-call-delta', index: 1, id: 'id', argumentsDelta: '' }, stop], /unsupported .*block/i],
    ['tool block end', [text, { type: 'block-end', index: 1, block: { type: 'tool-call', id: 'id', name: 'x', arguments: '{}' } }, stop], /unsupported .*block/i],
    ['oversize text delta', [{ ...text, text: 'x'.repeat(300_000) }, stop], /output limit/i],
    ['oversize closed block', [{ type: 'block-end', index: 0, block: { type: 'text', text: 'x'.repeat(300_000) } }, stop], /output limit/i],
    ['oversize reasoning', [{ type: 'reasoning-delta', index: 0, text: 'x'.repeat(300_000) }, text, stop], /output limit/i],
  ])('does not return partial text on %s', async (_description, chunks, reason) => {
    const { provider, models } = await host()
    respond(provider, ...chunks)
    await expect(models.extract(request())).rejects.toThrow(reason)
    expect(provider.stream).toHaveBeenCalledTimes(1)
  })

  it.each([undefined, NaN, -1, 0])('enforces a low route output cap even if input usage is %s', async inputTokens => {
    const { provider, models } = await host()
    provider.setSessionMaxTokens(16)
    respond(provider, text, { type: 'usage', usage: { inputTokens, outputTokens: 17 } }, stop)
    await expect(models.extract(request({ sessionId: 'private-session' }))).rejects.toThrow(/output limit/i)
    expect(provider.prepareCall).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ maxTokens: 16 }), expect.any(AbortSignal))
  })

  it('enforces the prepared cap if it is lower than the requested cap', async () => {
    const { provider, models } = await host()
    provider.prepareCall.mockImplementationOnce(async route => ({
      config: { ...route, temperature: 0.1, maxTokens: 3 }, retryPolicy: {}, adapterDefaults: {}, stream: provider.stream,
    }))
    respond(provider, text, { type: 'usage', usage: { inputTokens: 3, outputTokens: 4 } }, stop)
    await expect(models.extract(request())).rejects.toThrow(/output limit/i)
  })

  it('does not disclose raw provider errors in the extraction response', async () => {
    const { provider, models } = await host()
    const sensitive = 'https://secret-key@example.invalid/provider'
    provider.prepareCall.mockRejectedValueOnce(new Error(sensitive))
    await expect(models.extract(request())).rejects.toThrow(/^model preparation failed$/i)
    respond(provider, text, { type: 'finish', reason: { kind: 'error', failure: { code: 'AUTH', message: sensitive } } })
    await expect(models.extract(request())).rejects.toThrow(/^model extraction failed: error finish$/i)
    provider.stream.mockImplementationOnce(async function* () { yield text; throw new Error(sensitive) })
    await expect(models.extract(request())).rejects.toThrow(/^model extraction stream failed$/i)
  })

  it('honors a pre-aborted signal without provider work', async () => {
    const { provider, models } = await host()
    const error = new Error('cancelled by caller')
    const signal = AbortSignal.abort(error)
    await expect(models.extract(request({ signal }))).rejects.toBe(error)
    await expect(models.catalog({ signal })).rejects.toBe(error)
    expect(provider.prepareCall).not.toHaveBeenCalled()
    expect(provider.listProviders).not.toHaveBeenCalled()
  })

  it('rejects an in-flight cancelled stream even while the provider is stalled', async () => {
    const { provider, models } = await host()
    const started = Promise.withResolvers<void>()
    const resume = Promise.withResolvers<void>()
    const closed = Promise.withResolvers<void>()
    provider.stream.mockImplementationOnce(async function* () {
      try { started.resolve(); await resume.promise; yield text; yield stop }
      finally { closed.resolve() }
    })
    const controller = new AbortController()
    const pending = models.extract(request({ signal: controller.signal }))
    await started.promise
    const error = new Error('cancelled during stream')
    controller.abort(error)
    try { await expect(pending).rejects.toBe(error) }
    finally { resume.resolve() }
    await closed.promise
  })

  it('times out a stalled preparation and never dispatches if preparation subsequently resolves', async () => {
    const { provider, models } = await host()
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    const prepared = Promise.withResolvers<Awaited<ReturnType<typeof provider.prepareCall>>>()
    provider.prepareCall.mockReturnValueOnce(prepared.promise)
    try {
      const failure = expect(models.extract(request())).rejects.toThrow(/model extraction timed out/i)
      await vi.advanceTimersByTimeAsync(60_000)
      await failure
      expect(provider.prepareCall.mock.calls[0]![1]?.aborted).toBe(true)
      prepared.resolve({ config: { temperature: 0.1 }, retryPolicy: {}, adapterDefaults: {}, stream: provider.stream })
      await vi.advanceTimersByTimeAsync(0)
      expect(provider.stream).not.toHaveBeenCalled()
    } finally { vi.useRealTimers() }
  })

  it('times out waiting for EOF after stop and requests cleanup without waiting for it', async () => {
    const { provider, models } = await host()
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    const eof = Promise.withResolvers<IteratorResult<unknown>>()
    const closed = Promise.withResolvers<IteratorResult<unknown>>()
    const close = vi.fn(() => closed.promise)
    const next = vi.fn(() => eof.promise)
      .mockResolvedValueOnce({ done: false, value: text })
      .mockResolvedValueOnce({ done: false, value: stop })
    provider.stream.mockImplementationOnce(() => ({
      [Symbol.asyncIterator]() { return this }, next, return: close,
    }) as unknown as AsyncGenerator<unknown>)
    try {
      const failure = expect(models.extract(request())).rejects.toThrow(/model extraction timed out/i)
      await vi.advanceTimersByTimeAsync(0)
      expect(next).toHaveBeenCalledTimes(3)
      await vi.advanceTimersByTimeAsync(60_000)
      await failure
      expect(close).toHaveBeenCalledOnce()
    } finally {
      eof.resolve({ done: true, value: undefined })
      closed.resolve({ done: true, value: undefined })
      vi.useRealTimers()
    }
  })

  it('rejects catalog cancellation while model directory requests are stalled', async () => {
    const { provider, models } = await host()
    const dir = Promise.withResolvers<never[]>()
    const loading = Promise.withResolvers<void>()
    provider.listModels.mockImplementation(() => { loading.resolve(); return dir.promise })
    const controller = new AbortController()
    const pending = models.catalog({ signal: controller.signal })
    await loading.promise
    const error = new Error('cancelled during directory load')
    controller.abort(error)
    try { await expect(pending).rejects.toBe(error) }
    finally { dir.resolve([]) }
  })
})
