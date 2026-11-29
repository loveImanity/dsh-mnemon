import { describe, expect, it } from 'vitest'
import type { MemoryRuntime } from '../src/core/runtime.ts'
import type { HostAgent, HostContextShape, ToolDefinition } from '../src/host/dsh.ts'
import type { MnemonAgentRuntimeSource } from '../src/host/runtime.ts'
import { registerTools } from '../src/host/tools.ts'

describe('memory_source tool', () => {
  it('advertises the exact host route safety contract to consumers', async () => {
    const sdk = await import('../src/sdk/index.ts')
    expect(Reflect.get(sdk, 'experimentalMemorySourceToolVersion')).toBe(1)
  })

  it('only dispatches a pinned memory-source route and never accepts session identifiers', async () => {
    const registered = new Map<string, ToolDefinition>()
    const calls: unknown[][] = []
    const agent = { id: 'parent', session: { header: { cwd: process.cwd() } } } as unknown as HostAgent
    const routes = [{ id: 'private/original', sourceRouteId: 'memory-source', sourceInstanceKey: 'membridge' }, { id: 'private/search', sourceRouteId: 'search', sourceInstanceKey: 'membridge' }]
    let serving = 'g1', retireDuringRead = false
    const graph = { config: { storageScope: 'workspace' }, memoryComposition: { current: () => ({ id: serving }) }, composableTurns: { activeTurn: () => ({ turnId: 'parent:1', view: { id: 'view-1', routes, runtimeGeneration: 'g1' } }), executeRoute: async (...args: unknown[]) => { calls.push(args); if (retireDuringRead) serving = 'g2'; return { output: { messages: ['original'] } } } } }
    const runtime = { config: {}, forAgent: () => graph } as unknown as MnemonAgentRuntimeSource
    const snapshot = { sources: [{ definition: { manifest: { typeId: 'mine', routes: [{ id: 'memory-source' }] } } }] }
    const runtimeContributions = { onCommittedContributionsChanged: () => () => {}, committedContributionSnapshot: () => snapshot } as unknown as MemoryRuntime
    const dispose = registerTools({ tools: { register: (tool: ToolDefinition) => { registered.set(tool.name, tool); return () => registered.delete(tool.name) } } } as unknown as HostContextShape, runtime, {} as never, runtimeContributions)
    try {
      const tool = registered.get('memory_source')
      expect(tool).toBeDefined()
      const signal = new AbortController().signal
      const invoke = (args: object) => Promise.resolve().then(() => tool!.execute(args as never, { agent, signal }))
      const input = { cardId: 'card', revision: 1, sourceRef: 'opaque' }
      await expect(invoke({ ...input, routeId: 'private/search' })).rejects.toThrow(/route.*unavailable/i)
      await expect(invoke({ ...input, routeId: 'private/original', sessionId: 'forged' })).rejects.toThrow(/invalid/i)
      expect(calls).toHaveLength(0)
      await expect(invoke({ ...input, routeId: 'private/original' })).resolves.toEqual({ messages: ['original'] })
      expect(calls).toEqual([['parent:1', 'private/original', input, signal]])
      const child = { id: 'child', session: { header: { cwd: process.cwd(), origin: 'subagent' } } } as unknown as HostAgent
      await expect(Promise.resolve().then(() => tool!.execute({ ...input, routeId: 'private/original' } as never, { agent: child, signal }))).rejects.toThrow(/owning foreground agent/)
      await expect(Promise.resolve().then(() => registered.get('mnemon_view_route')!.execute({ input, routeId: 'private/original' } as never, { agent: child, signal }))).rejects.toThrow(/owning foreground agent/)
      expect(calls).toHaveLength(1)
      retireDuringRead = true
      await expect(invoke({ ...input, routeId: 'private/original' })).rejects.toThrow(/original.*authority/i)
      serving = 'g1'
      await expect(Promise.resolve().then(() => registered.get('mnemon_view_route')!.execute({ input, routeId: 'private/original' } as never, { agent, signal }))).rejects.toThrow(/original.*authority/i)
      expect(calls).toHaveLength(3)
    } finally { dispose() }
  })
})
