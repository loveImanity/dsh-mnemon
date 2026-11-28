import { describe, expect, it } from 'vitest'
import { defineMemoryStrategy } from '../src/core/definitions.ts'
import type { ComposableMemoryView, MemoryStrategyDefinition } from '../src/core/contracts/index.ts'
import { resolveReviewPolicy } from '../src/host/review-policy.ts'
import { MnemonSubagentCoordinator } from '../src/host/subagent.ts'
import type { ComposableMemoryTurn } from '../src/core/turns.ts'
import { runtimeSource, parent, subagents, toolRegistry } from './fixtures/subagent-coordinator.ts'

const policy = {
  persona: 'Extract explicit personal and team statements. Never publish candidates.',
  outputSchema: { type: 'object', properties: { summary: { type: 'string' }, action: { type: 'string', enum: ['skipped', 'candidate', 'stored'] } }, required: ['summary', 'action'], additionalProperties: false },
  targets: [{ sourceTypeId: 'team', routes: ['search'], actions: ['propose'] }],
}
const definition = () => ({ manifest: { apiVersion: 'dsh-mnemon/v1', kind: 'strategy', typeId: 'test-review', packageName: 'test-review', deterministic: true, supportedSourceRoles: ['*'], maxSources: 2, maxRoutes: 4, maxActions: 4, workflows: ['idle-review'], idleReviewPolicy: structuredClone(policy) }, compose: () => ({ strategyTypeId: 'test-review', sources: [], explanation: 'test' }) }) as MemoryStrategyDefinition
const instances = [{ sourceInstanceKey: 'source:team', sourceTypeId: 'team' }, { sourceInstanceKey: 'source:other', sourceTypeId: 'other' }]
function view() {
  return { routes: [{ id: 'team-search', sourceInstanceKey: 'source:team', sourceRouteId: 'search', capability: 'search', inputSchema: { type: 'object' } }], actionOffers: [
    { id: 'team-propose', sourceInstanceKey: 'source:team', sourceActionId: 'propose', capability: 'write', inputSchema: { type: 'object' } },
    { id: 'team-approve', sourceInstanceKey: 'source:team', sourceActionId: 'approve', capability: 'write', inputSchema: { type: 'object' } },
    { id: 'other-propose', sourceInstanceKey: 'source:other', sourceActionId: 'propose', capability: 'write', inputSchema: { type: 'object' } },
  ] } as unknown as Pick<ComposableMemoryView, 'routes' | 'actionOffers'>
}
const permitted = () => true

describe('experimental declarative idle review policy', () => {
  it('runs a custom reviewer without Runtime/Documents and keeps native delegation', async () => {
    const turn = { turnId: 'test', view: { ...view(), id: 'policy-view' } } as unknown as ComposableMemoryTurn
    const runtime = runtimeSource(undefined, undefined, undefined, { activeTurn: () => turn })
    const agent = parent()
    const generation = runtime.forAgent(agent).memoryComposition.acquire().generation
    Object.assign(generation.strategy.definition.manifest, { typeId: 'test-review', workflows: ['idle-review'], idleReviewPolicy: policy })
    generation.sourceInstances = () => instances as ReturnType<typeof generation.sourceInstances>
    const host = subagents({ summary: 'Nothing explicit to remember.', action: 'skipped' })
    const registry = toolRegistry()
    const coordinator = new MnemonSubagentCoordinator(registry.withReviewPublication(host.value), runtime, registry.value)
    try {
      expect(coordinator.canReview(agent)).toBe(true)
      await expect(coordinator.review(agent, new AbortController().signal)).resolves.toMatchObject({ delegated: true, action: 'skipped' })
      const request = host.start.mock.calls[0]![1]!
      expect(request.persona).toContain(policy.persona)
      expect(request.toolFilter!.allow).toContain('mnemon_view_action')
      expect(request.toolFilter!.allow).not.toContain('mnemon_document_create')
    } finally { coordinator.dispose(); runtime.executions.dispose() }
  })
  it('requires explicit workflow opt-in and validates bounded policy contracts', () => {
    expect(defineMemoryStrategy(definition()).manifest.idleReviewPolicy).toEqual(policy)
    const noOptIn = definition(); noOptIn.manifest.workflows = []
    expect(() => defineMemoryStrategy(noOptIn)).toThrow(/idle-review/)
    const invalid = definition(); invalid.manifest.idleReviewPolicy!.targets[0]!.actions = []
    expect(() => defineMemoryStrategy(invalid)).toThrow(/action/)
    const schema = definition(); schema.manifest.idleReviewPolicy!.outputSchema = { type: 'object', properties: {} }
    expect(() => defineMemoryStrategy(schema)).toThrow(/summary/)
    const oversized = definition(); oversized.manifest.idleReviewPolicy!.persona = 'a'.repeat(32_001)
    expect(() => defineMemoryStrategy(oversized)).toThrow(/long/)
  })
  it('selects only the exact offered operations, never another action or Source', () => {
    const plan = resolveReviewPolicy(policy, view(), instances, permitted)!
    expect(plan.tools).toEqual(['mnemon_view_route', 'mnemon_view_action'])
    expect(plan.guard({ name: 'mnemon_view_action', arguments: { offerId: 'team-propose' } })).toBeUndefined()
    expect(plan.guard({ name: 'mnemon_view_route', arguments: { routeId: 'team-search' } })).toBeUndefined()
    for (const offerId of ['team-approve', 'other-propose', 'unknown']) expect(plan.guard({ name: 'mnemon_view_action', arguments: { offerId } })).toMatch(/not permitted/)
    expect(plan.guard({ name: 'mnemon_view_action', arguments: {} })).toMatch(/not permitted/)
    expect(plan.guard({ name: 'mnemon_runtime_memory', arguments: {} })).toMatch(/not permitted/)
    expect(plan.guard({ name: 'run_code' })).toBeUndefined() // transport; inner dispatch is guarded too
    expect(plan.persona).toContain('team-propose')
    expect(plan.persona).not.toContain('team-approve')
  })
  it('keeps automatic read participation separate from write participation', () => {
    const plan = resolveReviewPolicy(policy, view(), instances, (_type, operation) => operation !== 'read')!
    expect(plan.tools).toEqual(['mnemon_view_action'])
    expect(plan.guard({ name: 'mnemon_view_route', arguments: { routeId: 'team-search' } })).toMatch(/not permitted/)
  })
  it('does not turn declarations into authority, nor choose among ambiguous instances', () => {
    expect(resolveReviewPolicy(policy, view(), instances, () => false)).toBeUndefined()
    const restricted = view(); restricted.actionOffers[0]!.authority = 'human-only'
    expect(resolveReviewPolicy(policy, restricted, instances, permitted)).toBeUndefined()
    expect(resolveReviewPolicy(policy, view(), [...instances, { sourceInstanceKey: 'source:second-team', sourceTypeId: 'team' }], permitted)).toBeUndefined()
    expect(resolveReviewPolicy(policy, { ...view(), actionOffers: [] }, instances, permitted)).toBeUndefined()
  })
})
