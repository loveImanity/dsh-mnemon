import { existsSync, mkdirSync, mkdtempSync, rmdirSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { COMPOSABLE_MEMORY_API_VERSION, type MemoryCapability, type MemorySourceDefinition, type MemoryStrategyDefinition } from '../src/core/contracts/index.ts'
import { MemoryRuntime } from '../src/core/runtime.ts'
import { resolveConfig } from '../src/host/config.ts'
import { createMembridgeHistoryAccess } from '../src/host/membridge-history-access.ts'
import { createRuntimeGraph, LiveMnemonRuntime } from '../src/host/runtime.ts'

const PERSONAL = 'personal-memory-v2'
const TEAM = 'team-memory-v2'
const PACKAGE = 'dsh-mnemon-membridge'

function source(typeId: string, packageName = PACKAGE, capabilities: MemoryCapability[] = ['read', 'write']): MemorySourceDefinition {
  return {
    manifest: {
      apiVersion: COMPOSABLE_MEMORY_API_VERSION, kind: 'source', typeId, packageName,
      role: 'fixture', capabilities, consistency: 'exact-snapshot',
    },
    create: () => ({
      facts() { throw new Error('History permission must not probe Source storage') },
      project() { throw new Error('History permission must not project Source content') },
    }),
  }
}

const strategy: MemoryStrategyDefinition = {
  manifest: {
    apiVersion: COMPOSABLE_MEMORY_API_VERSION, kind: 'strategy', typeId: 'fixture',
    packageName: 'dsh-mnemon-strategy-fixture', deterministic: true,
    supportedSourceRoles: ['fixture'], maxSources: 4, maxRoutes: 1, maxActions: 1,
  },
  compose() { throw new Error('History permission must not compose a View') },
}

const cleanup: Array<() => Promise<void>> = []
afterEach(async () => { for (const release of cleanup.splice(0)) await release() })

function fixture(sources = [source(PERSONAL), source(TEAM)]) {
  const root = mkdtempSync(join(tmpdir(), 'mnemon-history-access-'))
  const workspace = join(root, 'removed workspace')
  const dataDir = join(root, 'host-data')
  const engine = new MemoryRuntime()
  const install = (entry: string, definitions: MemorySourceDefinition[]) =>
    engine.service.installContributions({ sources: definitions }, { instanceId: entry })
  install('include:fixture', sources)
  engine.service.installContributions({ strategies: [strategy] }, { instanceId: 'fixture-strategy' })
  const config = resolveConfig({ storageScope: 'workspaces', dataDir,
    memoryTopology: { strategyId: 'fixture', layers: {
      [PERSONAL]: { participation: { recall: 'manual', write: 'manual' } },
      [TEAM]: { participation: { recall: 'manual', write: 'manual' } },
      'memory-spaces': { participation: { maintenance: 'off' } },
    } },
  })
  const graph = createRuntimeGraph(config, undefined, engine)
  const runtime = new LiveMnemonRuntime(graph, undefined, undefined, engine)
  cleanup.push(async () => {
    runtime.dispose()
    await engine.dispose()
    rmSync(root, { recursive: true, force: true })
  })
  return { root, workspace, dataDir, engine, config, graph, runtime, install }
}

it('looks up actual Source ownership by instance, not by the Loader entry or type name', () => {
  const f = fixture([source(PERSONAL, 'dsh-other-source', ['read']), source(TEAM)])
  const generation = f.graph.memoryComposition.current()!
  expect(generation.sourceOwnership('source:include:fixture/personal-memory-v2')).toEqual({ packageName: 'dsh-other-source', capabilities: ['read'] })
  expect(generation.sourceOwnership('source:include:fixture/team-memory-v2')).toEqual({ packageName: PACKAGE, capabilities: ['read', 'write'] })
  expect(generation.sourceOwnership('source:missing')).toBeUndefined()
})

describe('MemBridge history Host access', () => {
  it('admits reads and writes for both Sources without a registered or existing workspace or a store write', () => {
    const f = fixture()
    // A missing path must remain admissible even with workspace exclusion configured.
    f.config.excludedWorkspaces.push(f.root)
    const admit = createMembridgeHistoryAccess(f.runtime)
    expect(existsSync(f.workspace)).toBe(false)
    for (const capability of ['read', 'write'] as const) {
      const access = admit(f.workspace, capability)
      expect(() => access.assert(PERSONAL)).not.toThrow()
      expect(() => access.assert(TEAM)).not.toThrow()
    }
    expect(existsSync(f.dataDir)).toBe(false)
  })

  it.each(['', 'relative/path', '../escaped', 'C:drive-relative', 'file:///bad/path', join(tmpdir(), 'bad\0path')])(
    'rejects an invalid or non-absolute path at admission: %j', (path) => {
      const f = fixture()
      expect(() => createMembridgeHistoryAccess(f.runtime)(path, 'read')).toThrow(/absolute/)
    },
  )

  it.runIf(process.platform === 'win32')('rejects an absolute-looking path rooted at the current Windows drive', () => {
    const f = fixture()
    expect(() => createMembridgeHistoryAccess(f.runtime)('\\drive-root-relative', 'read')).toThrow(/absolute/)
  })

  it('invalidates admitted access on graph replacement even with the same generation ID', () => {
    const f = fixture()
    const access = createMembridgeHistoryAccess(f.runtime)(f.workspace, 'read')
    const next = createRuntimeGraph(f.config, undefined, f.engine)
    expect(next.memoryComposition.current()?.id).toBe(f.graph.memoryComposition.current()?.id)
    f.runtime.swap(next)
    expect(() => access.assert(PERSONAL)).toThrow(/changed/)
  })

  it('invalidates admitted access on a Serving generation change within the same graph', () => {
    const f = fixture()
    const admit = createMembridgeHistoryAccess(f.runtime)
    const access = admit(f.workspace, 'write')
    f.install('unrelated-entry', [source('unrelated')])
    expect(() => access.assert(PERSONAL)).toThrow(/changed/)
    expect(() => admit(f.workspace, 'write').assert(PERSONAL)).not.toThrow()
  })

  it('denies access after runtime disposal', () => {
    const f = fixture()
    const access = createMembridgeHistoryAccess(f.runtime)(f.workspace, 'read')
    f.runtime.dispose()
    expect(() => access.assert(PERSONAL)).toThrow(/disposed/)
  })

  it('denies access without a Serving generation', async () => {
    const f = fixture()
    await f.graph.memoryComposition.dispose()
    const access = createMembridgeHistoryAccess(f.runtime)(f.workspace, 'read')
    expect(() => access.assert(PERSONAL)).toThrow(/Serving/)
  })

  it('denies access when the captured generation is disposed', async () => {
    const f = fixture()
    const access = createMembridgeHistoryAccess(f.runtime)(f.workspace, 'read')
    await f.graph.memoryComposition.current()!.dispose()
    expect(() => access.assert(PERSONAL)).toThrow(/disposed/)
  })

  it('rechecks the actual workspace against current exclusion policy', () => {
    const f = fixture()
    const access = createMembridgeHistoryAccess(f.runtime)(f.root, 'read')
    expect(() => access.assert(PERSONAL)).not.toThrow()
    f.config.excludedWorkspaces.push(f.root)
    expect(() => access.assert(PERSONAL)).toThrow(/excludedWorkspaces/)
  })

  it('keeps explicitly excluded history blocked after its workspace directory is deleted', () => {
    const f = fixture()
    mkdirSync(f.workspace)
    const access = createMembridgeHistoryAccess(f.runtime)(f.workspace, 'read')
    f.config.excludedWorkspaces.push(`${f.workspace}/.`)
    expect(() => access.assert(PERSONAL)).toThrow(/excludedWorkspaces/)
    rmdirSync(f.workspace)
    expect(f.runtime.workspaceParticipation(f.workspace)).toMatchObject({ excluded: false, reason: 'workspace-unavailable' })
    expect(() => access.assert(PERSONAL)).toThrow(/excludedWorkspaces/)
  })

  it.runIf(process.platform === 'win32')('matches the casing of deleted workspace exclusions conservatively on Windows', () => {
    const f = fixture()
    f.config.excludedWorkspaces.push(join(f.root, 'REMOVED WORKSPACE'))
    const access = createMembridgeHistoryAccess(f.runtime)(f.workspace, 'read')
    expect(existsSync(f.workspace)).toBe(false)
    expect(() => access.assert(PERSONAL)).toThrow(/excludedWorkspaces/)
  })

  it('rechecks matching layer enablement without blocking the other Source', () => {
    const f = fixture()
    const access = createMembridgeHistoryAccess(f.runtime)(f.workspace, 'read')
    expect(() => access.assert(TEAM)).not.toThrow()
    f.config.memoryTopology.layers[TEAM]!.enabled = false
    expect(() => access.assert(TEAM)).toThrow(/layer .* off/)
    expect(() => access.assert(PERSONAL)).not.toThrow()
  })

  it('rechecks Host writeEnabled without blocking reads', () => {
    const f = fixture()
    const admit = createMembridgeHistoryAccess(f.runtime)
    const read = admit(f.workspace, 'read')
    const write = admit(f.workspace, 'write')
    expect(() => write.assert(PERSONAL)).not.toThrow()
    f.config.writeEnabled = false
    expect(() => write.assert(PERSONAL)).toThrow(/read-only/)
    expect(() => read.assert(PERSONAL)).not.toThrow()
  })

  it.each([['read', 'recall', 'write'], ['write', 'write', 'read']] as const)(
    'rechecks only the manual policy channel for %s (%s)', (capability, channel, other) => {
      const f = fixture()
      const admit = createMembridgeHistoryAccess(f.runtime)
      const access = admit(f.workspace, capability)
      expect(() => access.assert(PERSONAL)).not.toThrow()
      f.config.memoryTopology.layers[PERSONAL]!.participation[channel] = 'off'
      expect(() => access.assert(PERSONAL)).toThrow(/does not allow manual/)
      expect(() => admit(f.workspace, other).assert(PERSONAL)).not.toThrow()
    },
  )

  it.each([
    { label: 'the Source is absent', sources: [source(TEAM)] },
    { label: 'the Source is from a lookalike package', sources: [source(PERSONAL, 'dsh-mnemon-membridge-fork')] },
    { label: 'two MemBridge Sources have the same type', sources: [source(PERSONAL)], duplicatePackage: PACKAGE },
    { label: 'the same type is claimed by another package', sources: [source(PERSONAL)], duplicatePackage: 'dsh-other-source' },
  ])('denies when $label', ({ sources, duplicatePackage }) => {
    const f = fixture(sources)
    if (duplicatePackage !== undefined) f.install('different-entry', [source(PERSONAL, duplicatePackage)])
    const access = createMembridgeHistoryAccess(f.runtime)(f.workspace, 'read')
    expect(() => access.assert(PERSONAL)).toThrow(/unique.*Source/)
  })

  it('requires the Source manifest to declare the requested capability', () => {
    const f = fixture([source(PERSONAL, PACKAGE, ['read'])])
    const admit = createMembridgeHistoryAccess(f.runtime)
    expect(() => admit(f.workspace, 'read').assert(PERSONAL)).not.toThrow()
    expect(() => admit(f.workspace, 'write').assert(PERSONAL)).toThrow(/capability/)
  })

  it('rejects unrecognized Source types even when provided by MemBridge', () => {
    const f = fixture([source('turns')])
    const access = createMembridgeHistoryAccess(f.runtime)(f.workspace, 'read')
    expect(() => Reflect.apply(access.assert, access, ['turns'])).toThrow(/unsupported.*Source/i)
  })

  it('rejects unrecognized capabilities at admission rather than treating them as reads', () => {
    const f = fixture()
    const admit = createMembridgeHistoryAccess(f.runtime)
    expect(() => Reflect.apply(admit, undefined, [f.workspace, 'mutate'])).toThrow(/capability/)
  })
})
