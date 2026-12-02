import { afterEach, describe, expect, it, vi } from 'vitest'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { MemoryRuntime } from '../src/core/runtime.ts'
import type { MemoryIdleReviewPolicy, MemoryJsonValue, MemoryMutationCompletion, MemoryStrategyDefinition, MemorySourceRuntime } from '../src/core/contracts/index.ts'
import { createMemoryMutationReceipt, defineMemorySource, defineMemoryStrategy } from '../src/sdk/index.ts'
import { resolveConfig } from '../src/host/config.ts'
import type { HostAgent, HostSubagentsService, HostSessionEvent } from '../src/host/dsh.ts'
import { createRuntimeGraph, LiveMnemonRuntime } from '../src/host/runtime.ts'
import { MnemonSubagentCoordinator } from '../src/host/subagent.ts'
import { resolveReviewPolicy } from '../src/host/review-policy.ts'
import { sessionLog } from './fixtures/session-log.ts'

const policy = (): MemoryIdleReviewPolicy & { sourceExecutor: { sourceTypeId: string; actionId: string } } => ({
  persona: 'The Source owns distillation.',
  outputSchema: { type: 'object', properties: { summary: { type: 'string' }, action: { type: 'string' } }, required: ['summary', 'action'] },
  targets: [{ sourceTypeId: 'distiller', routes: [], actions: ['extract'] }],
  sourceExecutor: { sourceTypeId: 'distiller', actionId: 'extract' },
})
function strategy(declaration: MemoryIdleReviewPolicy = policy(), excludedTypes: string[] = []): MemoryStrategyDefinition {
  return {
    manifest: { apiVersion: 'dsh-mnemon/v1', kind: 'strategy', typeId: 'source-review', packageName: 'test-source-review', deterministic: true,
      supportedSourceRoles: ['fixture'], maxSources: 4, maxRoutes: 4, maxActions: 8, workflows: ['idle-review'], idleReviewPolicy: declaration },
    compose: (_request, sources) => ({ strategyTypeId: 'source-review', explanation: 'Select declared fixture operations.',
      sources: sources.filter(source => !excludedTypes.includes(source.sourceTypeId)).map(source => ({ sourceInstanceKey: source.sourceInstanceKey, projection: { mode: 'routed', maxCharacters: 100 }, routeIds: [], actionIds: source.actionIds })) }),
  }
}
const releases: Array<() => Promise<void>> = []
afterEach(async () => { for (const release of releases.splice(0).reverse()) await release() })
function fixture(options: { details?: MemoryJsonValue; completion?: MemoryMutationCompletion; offered?: boolean; duplicate?: boolean; authority?: string; executor?: boolean; team?: 'selected' | 'unselected'; duplicateTeam?: boolean; teamWritable?: boolean;
  onMutate?: (request: Parameters<NonNullable<MemorySourceRuntime['mutate']>>[0]) => Promise<void> } = {}) {
  const extensions = new MemoryRuntime()
  const requests: Parameters<NonNullable<MemorySourceRuntime['mutate']>>[0][] = []
  for (let index = 0; index < (options.duplicate ? 2 : 1); index++) extensions.service.installContributions({ sources: [defineMemorySource({
    manifest: { apiVersion: 'dsh-mnemon/v1', kind: 'source', typeId: 'distiller', packageName: 'test-distiller', role: 'fixture',
      capabilities: ['project', 'write'], consistency: 'exact-snapshot', actions: [
        { id: 'extract', description: 'Run shared extraction.', capability: 'write', inputSchema: { type: 'object', additionalProperties: false }, ...(options.authority === undefined ? {} : { authority: options.authority }) },
        { id: 'other', description: 'Not the selected executor.', capability: 'write', inputSchema: { type: 'object' } },
      ] },
    create: context => ({
      facts: () => ({ sourceInstanceKey: context.sourceInstanceKey, sourceTypeId: 'distiller', role: 'fixture', availability: 'ready', revision: 'r1', capabilities: ['project', 'write'], routeIds: [], actionIds: options.offered === false ? ['other'] : ['extract', 'other'] }),
      project: () => ({ fragments: [], readGrant: { id: 'grant', sourceInstanceKey: context.sourceInstanceKey, schema: 'fixture/v1', value: {}, revision: 'r1', consistency: 'exact-snapshot' } }),
      mutate: async request => {
        requests.push(request)
        await options.onMutate?.(request)
        return createMemoryMutationReceipt(request.view.id, request.offer.id, context.sourceInstanceKey, 'r2', options.details ?? { applied: 1, skipped: 0, failed: 0 }, options.completion ?? 'committed')
      },
    }),
  })] }, { instanceId: 'distiller-' + index })
  if (options.team !== undefined) for (let index = 0; index < (options.duplicateTeam ? 2 : 1); index++) extensions.service.installContributions({ sources: [defineMemorySource({
    manifest: { apiVersion: 'dsh-mnemon/v1', kind: 'source', typeId: 'team', packageName: 'test-team', role: 'fixture', capabilities: ['project'], consistency: 'exact-snapshot' },
    create: context => ({
      facts: () => ({ sourceInstanceKey: context.sourceInstanceKey, sourceTypeId: 'team', role: 'fixture', availability: 'ready', revision: 'r1', capabilities: ['project'], routeIds: [], actionIds: [] }),
      project: () => ({ fragments: [], readGrant: { id: 'team-grant-' + index, sourceInstanceKey: context.sourceInstanceKey, schema: 'fixture/v1', value: { principalId: 'team-alice', bindingFingerprint: 'team-binding-' + index, ...(options.teamWritable === undefined ? {} : { writable: options.teamWritable }) }, revision: 'r1', consistency: 'exact-snapshot' } }),
    }),
  })] }, { instanceId: 'team-source-' + index })
  const declaration: MemoryIdleReviewPolicy = policy()
  if (options.executor === false) delete declaration.sourceExecutor
  const releaseStrategy = extensions.service.installContributions({ strategies: [defineMemoryStrategy(strategy(declaration, options.team === 'unselected' ? ['team'] : []))] }, { instanceId: 'review-strategy' })
  const dir = mkdtempSync(join(tmpdir(), 'mnemon-source-executor-'))
  releases.push(async () => { rmSync(dir, { recursive: true, force: true }) })
  const graph = createRuntimeGraph(resolveConfig({ cliPath: '/fake/mnemon', storageScope: 'custom', dataDir: dir, idleReview: { provider: 'fork', fallback: 'skip', silent: true } }), undefined, extensions)
  const live = new LiveMnemonRuntime(graph, undefined, undefined, extensions)
  const events: HostSessionEvent[] = [
    { type: 'user/message', time: 100, data: { role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'Remember this direct user fact.' }] } },
    { type: 'turn/start', data: { turn: 1 } }, { type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } },
  ]
  const agent = { id: 'source-review-parent', status: 'idle', session: { header: {}, ...sessionLog(events) }, ctx: { tools: { get: () => undefined } } } as unknown as HostAgent
  const start = vi.fn(() => { throw new Error('A second LLM/delegate must not run') })
  const coordinator = new MnemonSubagentCoordinator({ start, list: () => [] } as unknown as HostSubagentsService, live)
  releases.push(async () => { coordinator.dispose(); live.dispose(); await extensions.dispose() })
  return { graph, live, agent, coordinator, requests, events, start, replacePolicy(next: MemoryIdleReviewPolicy) {
    releaseStrategy()
    extensions.service.installContributions({ strategies: [defineMemoryStrategy(strategy(next))] }, { instanceId: 'replacement-review-strategy' })
  } }
}

describe('experimental exact Source idle review executor', () => {
  it('executes the pinned offer with empty input and out-of-band evidence, without tools, provider or second LLM', async () => {
    const f = fixture()
    const admission = vi.fn()
    expect(f.coordinator.canReview(f.agent)).toBe(true)
    await expect(f.coordinator.review(f.agent, new AbortController().signal, admission)).resolves.toMatchObject({ delegated: false, action: 'committed' })
    expect(admission).toHaveBeenCalledOnce()
    expect(f.requests).toHaveLength(1)
    expect(f.requests[0]).toMatchObject({ input: {}, offer: { sourceActionId: 'extract' }, context: { review: { kind: 'idle-review', sessionId: 'source-review-parent', turn: 1, entries: [{ seq: 0, time: 100, text: 'Remember this direct user fact.' }] } } })
    expect(f.start).not.toHaveBeenCalled()
    expect(f.graph.composableTurns.activeTurn(f.agent.id)).toBeUndefined()
    expect(f.coordinator.snapshot().reviews).toBe(1)
  })
  it('keeps default provider-unavailable skipping ahead of native admission', async () => {
    const f = fixture({ executor: false })
    f.agent.ctx!.tools!.get = () => ({}) as never
    const admission = vi.fn()
    await expect(f.coordinator.review(f.agent, new AbortController().signal, admission)).resolves.toMatchObject({ action: 'skipped' })
    expect(admission).not.toHaveBeenCalled()
    expect(f.requests).toHaveLength(0)
  })
  it.each([
    { team: 'selected', write: 'automatic', enabled: true, expected: ['distiller', 'team'] },
    { team: 'selected', write: 'automatic', enabled: false, expected: ['distiller'] },
    { team: 'selected', write: 'off', enabled: true, expected: ['distiller'] },
    { team: 'selected', write: 'manual', enabled: true, expected: ['distiller'] },
    { team: 'unselected', write: 'automatic', enabled: true, expected: ['distiller'] },
  ] as const)('bounds orchestrated domains to pinned Sources and automatic write participation: %j', async ({ team, write, enabled, expected }) => {
    const f = fixture({ team })
    f.graph.config.memoryTopology.layers.team = { enabled, adapterIds: [], participation: { projection: 'automatic', recall: 'automatic', write, maintenance: 'automatic' } }
    await expect(f.coordinator.review(f.agent, new AbortController().signal)).resolves.toMatchObject({ action: 'committed' })
    expect(f.requests[0]?.context?.sourceTypes).toEqual([...expected])
    expect(f.requests[0]?.context?.sourcePrincipals).toEqual(expected.some(type => type === 'team') ? { team: 'team-alice' } : {})
    expect(f.requests[0]?.input).toEqual({})
  })
  it('excludes a reader-only team grant while retaining the private executor target', async () => {
    const f = fixture({ team: 'selected', teamWritable: false })
    await expect(f.coordinator.review(f.agent, new AbortController().signal)).resolves.toMatchObject({ action: 'committed' })
    expect(f.requests).toHaveLength(1)
    expect(f.requests[0]?.context?.sourceTypes).toEqual(['distiller'])
    expect(f.requests[0]?.context?.sourcePrincipals).toEqual({})
  })
  it('omits ambiguous Source principals rather than selecting one grant', async () => {
    const f = fixture({ team: 'selected', duplicateTeam: true })
    await expect(f.coordinator.review(f.agent, new AbortController().signal)).resolves.toMatchObject({ action: 'committed' })
    expect(f.requests[0]?.context?.sourceTypes).toEqual(['distiller', 'team'])
    expect(f.requests[0]?.context?.sourcePrincipals).toEqual({})
  })
  it('exposes pinned fingerprints and authorizes only in-scope writes before settlement', async () => {
    let authorize: ((type: string) => void) | undefined
    const f = fixture({ team: 'selected', onMutate: async request => {
      expect(request.context).toMatchObject({ sourceBindingFingerprints: { team: 'team-binding-0' } })
      authorize = (request.context as { authorize?: (type: string) => void })?.authorize
      expect(authorize).toBeTypeOf('function')
      expect(() => authorize!('team')).not.toThrow()
      expect(() => authorize!('foreign')).toThrow(/authoriz/i)
      f.graph.config.memoryTopology.layers.team = { enabled: true, adapterIds: [], participation: { projection: 'automatic', recall: 'automatic', write: 'manual', maintenance: 'automatic' } }
      expect(() => authorize!('team')).toThrow(/authoriz/i)
      expect(() => authorize!('distiller')).not.toThrow()
    } })
    await expect(f.coordinator.review(f.agent, new AbortController().signal)).resolves.toMatchObject({ action: 'committed' })
    expect(() => authorize!('distiller')).toThrow(/no longer active/i)
  })

  it('reauthorizes an in-flight action against workspace exclusion and turn lifetime', async () => {
    const f = fixture({ onMutate: async request => {
      const authorize = (request.context as { authorize?: (type: string) => void })?.authorize
      expect(authorize).toBeTypeOf('function')
      const participation = vi.spyOn(f.live, 'memoryParticipation').mockReturnValueOnce({ excluded: true })
      try { expect(() => authorize!('distiller')).toThrow(/disabled for this workspace/i) }
      finally { participation.mockRestore() }
      f.graph.composableTurns.endTurn(f.graph.composableTurns.activeTurn(f.agent.id)!.turnId)
      expect(() => authorize!('distiller')).toThrow(/ended turn/i)
    } })
    await f.coordinator.review(f.agent, new AbortController().signal)
  })

  it('omits a binding fingerprint for ambiguous grants', async () => {
    const f = fixture({ team: 'selected', duplicateTeam: true })
    await f.coordinator.review(f.agent, new AbortController().signal)
    expect(f.requests[0]?.context).toMatchObject({ sourceBindingFingerprints: {} })
  })

  it('reports skipped from successful zero-applied receipts, ignoring success prose', async () => {
    const f = fixture({ details: { applied: 0, skipped: 2, failed: 0, summary: 'committed all memories' } })
    await expect(f.coordinator.review(f.agent, new AbortController().signal)).resolves.toMatchObject({ delegated: false, action: 'skipped' })
    expect(f.requests).toHaveLength(1)
  })
  it.each([
    { details: { applied: 1, skipped: 0, failed: 1 }, completion: 'committed' },
    { details: { applied: 1, skipped: 0, failed: 0 }, completion: 'candidate' },
    { details: { applied: 0, skipped: 1, failed: 0 }, completion: 'unknown' },
    { details: { applied: -1, skipped: 0, failed: 0 }, completion: 'committed' },
    { details: { action: 'committed' }, completion: 'committed' },
  ] as const)('rejects failed, noncommitted or malformed Source receipts: %j', async options => {
    const f = fixture(options)
    await expect(f.coordinator.review(f.agent, new AbortController().signal)).rejects.toThrow(/receipt|committed|failed/i)
    expect(f.requests).toHaveLength(1)
    expect(f.graph.composableTurns.activeTurn(f.agent.id)).toBeUndefined()
  })
  it.each([{ offered: false }, { duplicate: true }, { authority: 'human-only' }])('skips unavailable explicit executors without fallback: %j', async options => {
    const f = fixture(options)
    await expect(f.coordinator.review(f.agent, new AbortController().signal)).resolves.toMatchObject({ delegated: false, action: 'skipped' })
    expect(f.requests).toHaveLength(0)
    expect(f.start).not.toHaveBeenCalled()
  })
  it('honors cancellation before opening a workflow', async () => {
    const f = fixture()
    await expect(f.coordinator.review(f.agent, AbortSignal.abort(new Error('cancelled source review')))).rejects.toThrow('cancelled source review')
    expect(f.requests).toHaveLength(0)
  })
  it('reauthorizes write configuration after native admission', async () => {
    const f = fixture()
    await expect(f.coordinator.review(f.agent, new AbortController().signal, () => { f.graph.config.writeEnabled = false })).resolves.toMatchObject({ action: 'skipped' })
    expect(f.requests).toHaveLength(0)
  })
  it('passes cancellation into the Source and rejects even a late committed receipt', async () => {
    const entered = Promise.withResolvers<void>(), finish = Promise.withResolvers<void>()
    const controller = new AbortController()
    const f = fixture({ onMutate: async request => { expect(request.signal?.aborted).toBe(false); entered.resolve(); await finish.promise; expect(request.signal?.aborted).toBe(true) } })
    const run = f.coordinator.review(f.agent, controller.signal)
    const failed = expect(run).rejects.toThrow('foreground resumed')
    await entered.promise
    controller.abort(new Error('foreground resumed'))
    finish.resolve()
    await failed
    expect(f.requests).toHaveLength(1)
    expect(f.graph.composableTurns.activeTurn(f.agent.id)).toBeUndefined()
  })
  it.each(['off', 'manual'] as const)('requires automatic write participation: %s', async write => {
    const f = fixture()
    f.graph.config.memoryTopology.layers.distiller = { enabled: true, adapterIds: [], participation: { projection: 'automatic', recall: 'automatic', write, maintenance: 'automatic' } }
    expect(f.coordinator.canReview(f.agent)).toBe(false)
    await expect(f.coordinator.review(f.agent, new AbortController().signal)).resolves.toMatchObject({ action: 'skipped' })
    expect(f.requests).toHaveLength(0)
  })
  it('does not execute an old pinned generation after a policy is removed at admission', async () => {
    const f = fixture()
    await expect(f.coordinator.review(f.agent, new AbortController().signal, () => {
      f.graph.memoryComposition.reconcile({ revision: 100, sources: [], strategies: [] })
    })).rejects.toThrow(/authorized/)
    expect(f.requests).toHaveLength(0)
    expect(f.graph.composableTurns.activeTurn(f.agent.id)).toBeUndefined()
  })
  it('does not execute an ended workflow turn', async () => {
    const f = fixture()
    await expect(f.coordinator.review(f.agent, new AbortController().signal, () => {
      const turn = f.graph.composableTurns.activeTurn(f.agent.id)!
      f.graph.composableTurns.endTurn(turn.turnId)
    })).rejects.toThrow(/turn/i)
    expect(f.requests).toHaveLength(0)
  })
  it('skips when there is no completed authoritative evidence checkpoint', async () => {
    const f = fixture()
    f.events.push({ type: 'turn/start', data: { turn: 2 } })
    await expect(f.coordinator.review(f.agent, new AbortController().signal)).resolves.toMatchObject({ action: 'skipped' })
    expect(f.requests).toHaveLength(0)
  })
  it('never falls back to a reviewer if hot reload removes the explicitly selected executor', async () => {
    const f = fixture()
    f.graph.config.idleReview.provider = 'spawn'
    f.agent.ctx!.tools!.get = () => ({}) as never
    const run = f.coordinator.review(f.agent, new AbortController().signal)
    const replacement: MemoryIdleReviewPolicy = policy(); delete replacement.sourceExecutor
    f.replacePolicy(replacement)
    await expect(run).resolves.toMatchObject({ action: 'skipped' })
    expect(f.requests).toHaveLength(0)
    expect(f.start).not.toHaveBeenCalled()
  })
  it('requires the selected executor to belong to declared target actions', () => {
    for (const sourceExecutor of [{ sourceTypeId: 'other', actionId: 'extract' }, { sourceTypeId: 'distiller', actionId: 'other' }, { sourceTypeId: '', actionId: 'extract' }]) {
      expect(() => defineMemoryStrategy(strategy({ ...policy(), sourceExecutor }))).toThrow(/executor|source type/i)
    }
  })
  it('does not select ambiguous offers or expand the declaration at resolution', () => {
    const offer = { id: 'extract-1', sourceInstanceKey: 'one', sourceActionId: 'extract', description: 'Extract.', capability: 'write' as const, inputSchema: { type: 'object' } }
    const view = { routes: [], actionOffers: [offer] }
    const instances = [{ sourceInstanceKey: 'one', sourceTypeId: 'distiller' }]
    expect(resolveReviewPolicy(policy(), view, instances, () => true)).toMatchObject({ executor: offer })
    expect(resolveReviewPolicy(policy(), { ...view, actionOffers: [offer, { ...offer, id: 'extract-2' }] }, instances, () => true)).toBeUndefined()
    expect(resolveReviewPolicy({ ...policy(), sourceExecutor: { sourceTypeId: 'distiller', actionId: 'other' } }, view, instances, () => true)).toBeUndefined()
  })
})
