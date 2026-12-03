import type { MemoryPluginDescriptor, MemorySourceDefinition, MemoryStrategyDefinition, MemoryStrategyExtensionDefinition } from '../core/contracts/index.ts'
import type { TaskAgentModelCatalog } from '../core/contracts/task-agent-model.ts'

export interface MemoryInstallContribution {
  plugin?: MemoryPluginDescriptor
  sources?: readonly MemorySourceDefinition[]
  strategies?: readonly MemoryStrategyDefinition[]
  strategyExtensions?: readonly MemoryStrategyExtensionDefinition[]
}

export interface InstallMemoryOptions {
  instanceId?: string
  artifactDigest?: string
  effectiveDigest?: string
}

export interface MemoryContributionService {
  installContributions(
    contribution: MemoryInstallContribution,
    options: InstallMemoryOptions & { instanceId: string },
  ): () => void
}

export interface MemoryTaskModelRoute {
  readonly provider: string
  readonly model: string
}

export interface MemoryTaskModelRouteRequest {
  /** Used for route selection only; never sent to the provider. */
  sessionId?: string
  workspacePath?: string
  /** An advertised DSH model, or the unchanged object returned by resolve(). */
  modelOverride?: MemoryTaskModelRoute
  signal?: AbortSignal
}

export interface MemoryTaskExtractionRequest extends MemoryTaskModelRouteRequest {
  task: 'membridge-extraction'
  instruction: string
  input: string
  signal: AbortSignal
  /** Trusted in-process authorization, called immediately before dispatch with the effective deadline signal. */
  beforeDispatch?: (signal: AbortSignal) => void | Promise<void>
}

export interface MemoryTaskExtractionResult {
  text: string
  /** Observed DSH counters: inputTokens is uncached input; cache tokens are separate and not returned. */
  usage?: { inputTokens: number; outputTokens: number }
}

/** Host-only one-shot generation for MemBridge; not a remote or Agent interface. */
export interface MnemonTaskModelsV1 {
  /** Consumers requiring a late guard must check this marker before sending evidence. */
  readonly supportsBeforeDispatch?: true
  catalog(options?: Pick<MemoryTaskModelRouteRequest, 'sessionId' | 'signal'>): Promise<TaskAgentModelCatalog>
  /** Capture the current route for a job. Pass this same object as modelOverride for every row. */
  resolve(options?: MemoryTaskModelRouteRequest): Promise<MemoryTaskModelRoute>
  extract(options: MemoryTaskExtractionRequest): Promise<MemoryTaskExtractionResult>
}

export interface MnemonLocalHistoryV1 {
  /** Caller must already authenticate a local owner and resolve trusted persistence metadata. */
  admit(workspacePath: string, capability: 'read' | 'write'): {
    assert(sourceTypeId: 'personal-memory-v2' | 'team-memory-v2'): void
  }
}

export interface MnemonMemoryService extends MemoryContributionService {
  /** Available from the experimental Host, not the standalone Core. */
  readonly taskModelsV1?: MnemonTaskModelsV1
  readonly localHistoryV1?: MnemonLocalHistoryV1
}

declare module '@deepseek-ai/cordis' {
  interface Context {
    mnemonMemory: MnemonMemoryService
  }
}
