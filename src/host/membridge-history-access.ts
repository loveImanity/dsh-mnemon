import { isAbsolute, parse } from 'node:path'
import { canonicalWorkspacePath } from '../sdk/workspace-storage.ts'
import { assertParticipation } from './access.ts'
import { expandUserPath } from './config/paths.ts'
import type { LiveMnemonRuntime } from './runtime.ts'
import { WORKSPACE_MEMORY_EXCLUDED } from './workspace-exclusion.ts'

type HistorySourceType = 'personal-memory-v2' | 'team-memory-v2'
type HistoryCapability = 'read' | 'write'

function matchesHistoricalExclusion(workspacePath: string, exclusions: readonly string[]): boolean {
  // The normal policy intentionally requires existing directories; persisted history does not.
  const workspace = canonicalWorkspacePath(workspacePath)
  // Missing suffixes retain their input casing. Prefer denial on Windows if only casing differs.
  const onWindows = process.platform === 'win32'
  const workspaceKey = onWindows ? workspace.toUpperCase() : workspace
  return exclusions.some((entry) => {
    try {
      const candidate = canonicalWorkspacePath(expandUserPath(entry.trim()))
      return (onWindows ? candidate.toUpperCase() : candidate) === workspaceKey
    } catch { return false } // Ignore invalid exclusion entries, as the normal policy does.
  })
}

/** The Host caller must authenticate the local owner and resolve the directory from native history first. */
export function createMembridgeHistoryAccess(runtime: LiveMnemonRuntime) {
  return (workspacePath: string, capability: HistoryCapability) => {
    if (typeof workspacePath !== 'string' || workspacePath.includes('\0') || !isAbsolute(workspacePath)
      || (process.platform === 'win32' && parse(workspacePath).root.length === 1)) {
      throw new Error('MemBridge history requires an absolute workspace path')
    }
    if (capability !== 'read' && capability !== 'write') throw new Error('Unsupported MemBridge history capability')

    // Use the existing Host graph. A persisted workspace need not have a live registry entry or graph.
    const graph = runtime.snapshot()
    const generation = graph.memoryComposition.current()
    return {
      assert(sourceTypeId: HistorySourceType): void {
        if (sourceTypeId !== 'personal-memory-v2' && sourceTypeId !== 'team-memory-v2') {
          throw new Error('Unsupported MemBridge history Source type')
        }
        if (runtime.snapshot() !== graph || graph.memoryComposition.current() !== generation) {
          throw new Error('MemBridge history memory composition changed')
        }
        if (generation === undefined) throw new Error('No Serving memory generation is available for MemBridge history')
        const config = graph.config
        const participation = runtime.workspaceParticipation(workspacePath)
        if (participation.excluded || (participation.reason === 'workspace-unavailable'
          && matchesHistoricalExclusion(workspacePath, config.excludedWorkspaces))) {
          throw new Error(WORKSPACE_MEMORY_EXCLUDED)
        }

        if (capability === 'write' && !config.writeEnabled) throw new Error('dsh-mnemon is configured read-only (writeEnabled: false)')
        if (config.memoryTopology.layers[sourceTypeId]?.enabled === false) {
          throw new Error(`Memory layer ${sourceTypeId} is off; turn it on to read or change it`)
        }
        assertParticipation(config, sourceTypeId, capability, 'manual')

        const matches = generation.sourceInstances().filter(source => source.sourceTypeId === sourceTypeId)
        const ownership = matches.length === 1 ? generation.sourceOwnership(matches[0]!.sourceInstanceKey) : undefined
        if (ownership?.packageName !== 'dsh-mnemon-membridge') {
          throw new Error(`No unique MemBridge Source is available for ${sourceTypeId}`)
        }
        if (!ownership.capabilities.includes(capability)) throw new Error(`MemBridge Source ${sourceTypeId} lacks ${capability} capability`)
      },
    }
  }
}
