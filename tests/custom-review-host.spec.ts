import { join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import AgentRegistry from '@deepseek-ai/dsh-agent'
import AgentLoop from '@deepseek-ai/dsh-agent-loop'
import LlmRuntime, { LlmAdapter, createUserMessage, type GenerateOptions, type StreamChunk } from '@deepseek-ai/dsh-llm'
import SessionStore, { SessionId } from '@deepseek-ai/dsh-session'
import SessionProjectionRegistry from '@deepseek-ai/dsh-session-projection'
import SubagentRuntime from '@deepseek-ai/dsh-subagent'
import SystemPrompt from '@deepseek-ai/dsh-system-prompt'
import { describe, expect, it, vi } from 'vitest'
import type { HostContextShape, HostAgent } from '../src/host/dsh.ts'
import { MnemonLifecycle } from '../src/host/lifecycle.ts'
import { MnemonSubagentCoordinator } from '../src/host/subagent.ts'
import { registerTools } from '../src/host/tools.ts'
import { installMemory, defineMemorySource, defineMemoryStrategy, workspaceStorageId } from '../src/sdk/index.ts'
import { compositionFixture } from './fixtures/composition.ts'
import { JsonlSessionPersistence } from './helpers/dsh-plugins.ts'
import { loadTools, loadWorkingDirectory, requireDsh } from './helpers/installed-dsh.ts'
const spawn = await import(requireDsh.resolve('@deepseek-ai/dsh-subagent-spawn-in-process'))
const fork = await import(requireDsh.resolve('@deepseek-ai/dsh-subagent-fork-in-process'))
// Exercise the actual sibling consumer, shared engine, cursor and Source implementations.
const consumer = await import(new URL('../../personal-team-memory/src/sources.mjs', import.meta.url).href)
const service = await import(new URL('../../personal-team-memory/src/team-service.mjs', import.meta.url).href)
const memoryLifecycle = await import(new URL('../../personal-team-memory/src/memory-lifecycle.mjs', import.meta.url).href)
const memoryStore = await import(new URL('../../personal-team-memory/src/store.mjs', import.meta.url).href)
type ExtractionRequest = { sources: Array<{ seq: number; line: number; text: string }>; domains: string[]; candidates: Record<string, unknown[]> }

describe('Source executor review with native Host and personal/team consumer', () => {
  for (const automatic of [false, true]) it(`commits both domains through one shared extraction, immediately visible to a reader (automatic=${automatic})`, async () => {
    const f = await compositionFixture({ storageScope: 'workspace', memoryTopology: { strategyId: 'personal-team' }, idleReviewMs: automatic ? 5_000 : 600_000,
      idleReview: { provider: 'spawn', silent: true, minIntervalMs: 5_000 } })
    for (const release of f.releases) await release()
    const token = 'source-executor-contributor-token-123456789'
    const readerToken = 'source-executor-reader-token-123456789'
    process.env.CUSTOM_REVIEW_TEST_TOKEN = token
    const server = service.createTeamServer({ dataDir: join(f.root, 'team'), tokens: [
      { token, principalId: 'alice', memberships: [{ teamId: 'acme', projectId: 'api', role: 'contributor' }] },
      { token: readerToken, principalId: 'bob', memberships: [{ teamId: 'acme', projectId: 'api', role: 'reader' }] },
    ] })
    const address = await server.listen()
    const endpoint = `http://127.0.0.1:${address.port}/v2`
    const workspaceId = workspaceStorageId(f.workspace)
    const config = { nativeReview: true, ownerId: 'alice', dataDir: join(f.root, 'personal'), workspaceStorageId,
      workspaces: { [workspaceId]: { team: { endpoint, tokenEnv: 'CUSTOM_REVIEW_TEST_TOKEN', teamId: 'acme', projectId: 'api' } } } }
    const extractionRequests: ExtractionRequest[] = []
    const consumerLife = memoryLifecycle.createMemoryLifecycle(config, { extract: async (request: ExtractionRequest) => {
      extractionRequests.push(request)
      const personal = request.sources.find(source => source.text.startsWith('【个人记忆】'))!
      const team = request.sources.find(source => source.text.startsWith('【团队事实】'))!
      return { decisions: [
        { action: 'add', domain: 'personal', seq: personal.seq, line: personal.line, card: { kind: 'preference', title: '我喜欢中文回答。', content: '我喜欢中文回答。', applicability: 'user-stated scope' } },
        { action: 'add', domain: 'team', seq: team.seq, line: team.line, card: { kind: 'fact', title: '本项目使用 Node 24。', content: '本项目使用 Node 24。', applicability: 'user-stated scope' } },
      ], usage: { inputTokens: 30, outputTokens: 15 } }
    } })
    const contexts: unknown[] = []
    await f.mount({ inject: ['mnemonMemory'], apply(ctx: Context) {
      const sourceConfig = { ...config, lifecycle: consumerLife }
      const sources = ['personal', 'team'].map(kind => {
        const definition = consumer.createSourceDefinition(kind, sourceConfig)
        const create = definition.create
        definition.create = (context: unknown) => {
          const runtime = create(context), mutate = runtime.mutate
          return { ...runtime, async mutate(request: unknown) { contexts.push(request); return mutate(request) } }
        }
        return defineMemorySource(definition)
      })
      installMemory(ctx, { sources, strategies: [defineMemoryStrategy(consumer.createStrategyDefinition(sourceConfig))] })
    } }, { instanceId: 'personal-team' })
    const ctx = new Context(), modelSessions: string[] = []
    class Model extends LlmAdapter {
      override async *stream(options: GenerateOptions): AsyncIterable<StreamChunk> {
        modelSessions.push(String(options.sessionId))
        if (String(options.sessionId) !== 'native-parent') throw new Error('Outer reviewer/delegated LLM must not run')
        yield { type: 'block-start', index: 0, blockType: 'text' }
        yield { type: 'text-delta', index: 0, text: 'Acknowledged.' }
        yield { type: 'block-end', index: 0, block: { type: 'text', text: 'Acknowledged.' } }
        yield { type: 'finish', reason: { kind: 'stop' } }
      }
    }
    await ctx.plugin(LlmRuntime); await ctx.plugin(SessionStore)
    await ctx.plugin(JsonlSessionPersistence, { root: join(f.root, 'sessions'), compression: 'none' })
    await ctx.plugin(SessionProjectionRegistry); await ctx.plugin(SystemPrompt); await loadTools(ctx)
    await ctx.plugin(AgentRegistry); await ctx.plugin(AgentLoop, { agents: [] }); await loadWorkingDirectory(ctx)
    await ctx.plugin(SubagentRuntime); await ctx.plugin(spawn, { providerName: 'spawn' }); await ctx.plugin(fork, { providerName: 'fork' })
    ctx.llm.registerAdapter(['fixture'], new Model())
    const host = ctx as unknown as HostContextShape
    const coordinator = new MnemonSubagentCoordinator(host.subagents, f.live, host)
    const stopTools = registerTools(host, f.live, coordinator, f.extensions)
    const lifecycle = new MnemonLifecycle(host, coordinator, f.live.config, f.live), stop = lifecycle.start()
    const parent = await ctx.agentLoop.create(SessionId('native-parent'), { provider: 'fixture', model: 'synthetic' }, { cwd: f.workspace })
    const hostParent = parent as unknown as HostAgent
    try {
      const turn = async () => {
        parent.followup(createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: '【个人记忆】我喜欢中文回答。\n【团队事实】本项目使用 Node 24。\n' + (automatic ? 'Synthetic unmarked context. '.repeat(20) : '') }] }))
        await parent.whenIdle()
      }
      await turn()
      expect(coordinator.canReview(hostParent)).toBe(true)
      if (automatic) {
        await turn()
        await vi.waitFor(() => expect(lifecycle.snapshot('native-parent').current, JSON.stringify(lifecycle.snapshot('native-parent')))
          .toMatchObject({ reviewRunning: false, lastReviewAction: 'committed' }), { timeout: 15_000 })
      } else {
        await expect(coordinator.review(hostParent, new AbortController().signal, () => undefined)).resolves.toMatchObject({ delegated: false, action: 'committed' })
      }
      expect(coordinator.snapshot().reviews).toBe(1)
      expect(extractionRequests).toHaveLength(1)
      expect(extractionRequests[0]).toMatchObject({ domains: ['personal', 'team'], candidates: { personal: [], team: [] } })
      expect(contexts).toHaveLength(1)
      expect(contexts[0]).toMatchObject({ input: {}, offer: { sourceActionId: 'distill-turn' }, context: {
        review: { sessionId: 'native-parent', kind: 'idle-review' }, sourceTypes: ['personal-memory-v2', 'team-memory-v2'],
        sourcePrincipals: { 'personal-memory-v2': 'alice', 'team-memory-v2': 'alice' },
      } })
      expect(modelSessions).toEqual(automatic ? ['native-parent', 'native-parent'] : ['native-parent'])
      const reader = new service.TeamClient({ endpoint, token: readerToken, teamId: 'acme', projectId: 'api' })
      const cards = await reader.search('Node')
      expect(cards).toHaveLength(1)
      expect(cards[0].status).toBe('published')
      expect(cards[0].evidence[0].locator).toMatch(/^session:native-parent:/u)
      expect(cards[0].content).not.toContain('中文')
      const personal = new memoryStore.MemoryStore({ filename: join(config.dataDir, 'personal.sqlite'), scope: { kind: 'personal', ownerId: 'alice' } })
      try { expect(personal.search('中文', { id: 'alice' })).toHaveLength(1) } finally { personal.close() }
      expect(consumerLife.status(workspaceId).cursors).toHaveLength(2)
    } finally {
      stop(); stopTools(); coordinator.dispose(); await ctx.fiber.dispose()
      await consumerLife.close(); await server.close(); await f.dispose(); delete process.env.CUSTOM_REVIEW_TEST_TOKEN
    }
  }, 30_000)
})
