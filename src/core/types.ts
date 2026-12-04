export type KeySource = string | readonly KeySource[] | (() => KeySource | Promise<KeySource>)

export type QueueOrder = "fifo" | "random"

export interface QueueSpec {
  enabled?: boolean
  limit?: number
  pauseMs?: number
  intervalMs?: number
  order?: QueueOrder
  concurrency?: number
}

export type QueueOptions = Required<QueueSpec>

export interface ModelSpec {
  id: string
  name?: string
  model?: string
  /** OpenCode model type: chat (default), image, video, ... */
  type?: string
  baseURL?: string
  keys?: KeySource
  apiKey?: KeySource
  pool?: string
  headers?: Record<string, string>
  body?: Record<string, unknown>
  limit?: { context?: number; input?: number; output?: number }
  queue?: QueueSpec
  cost?: unknown
  variants?: unknown
  capability?: {
    tools?: boolean
    input?: string[]
    output?: string[]
    temperature?: boolean
    reasoning?: unknown
  }
  enabled?: boolean
  status?: "alpha" | "beta" | "deprecated" | "active"
  package?: string
  compatibility?: Record<string, unknown>
  retry?: RetryScript
  request?: RequestScript
  source?: string
}

export interface PoolSpec {
  keys: KeySource
  /** Key selection order: `fifo` (default) round-robins, `random` picks uniformly among ready keys. */
  order?: QueueOrder
}

export interface BoxConfig {
  provider?: {
    id?: string
    name?: string
    package?: string
    activation?: "auto" | "enabled" | "disabled"
  }
  models: ModelSpec[]
  pools?: Record<string, PoolSpec>
  retry?: RetryConfig
  queue?: QueueSpec
  stateFile?: string
}

export interface LadderTier {
  times: number
  baseMs: number
  stepMs?: number
  capMs?: number
}

export interface RetryConfig {
  maxAttempts?: number
  baseMs?: number
  factor?: number
  capMs?: number
  retryAfter?: boolean
  ladder?: LadderTier[]
  script?: RetryScript
}

export interface KeyState {
  key: string
  index: number
  isolated: boolean
  cooldownMs: number
}

export type PoolView = KeyState

export interface RetryInput {
  sessionID: string
  providerID: string
  modelID: string
  attempt: number
  failures: number
  status?: number
  type?: string
  message?: string
  retryAfterMs?: number
  key?: string
  keyIndex?: number
  pool: PoolView[]
}

export interface RetryOutcome {
  retry: boolean
  delay?: number
  rotate?: boolean
  isolate?: boolean
  coolMs?: number
}

export type RetryScript = (input: RetryInput) => RetryOutcome | Promise<RetryOutcome>

export interface RequestInput {
  sessionID: string
  providerID: string
  modelID: string
  upstreamID: string
  kind: string
  request: Request
  key?: string
  attempt: number
  pool: PoolView[]
  headers: Headers
  body: unknown
  state: Record<string, unknown>
}

export type RequestScript = (
  input: RequestInput,
) => void | Request | Response | Promise<void | Request | Response>

export interface ProviderDefaults {
  id: string
  name: string
  package?: string
  activation: "auto" | "enabled" | "disabled"
}

export interface ResolvedModel {
  spec: ModelSpec
  keys: string[]
  poolKey: string
  keyless: boolean
  limit: { context: number; output: number }
  queue: QueueOptions
  /** Global retry merged with this model's own `retry` object. */
  retry: RetryConfig
}

export interface NormalizedConfig {
  provider: ProviderDefaults
  models: Map<string, ResolvedModel>
  pools: Map<string, PoolSpec>
  retry: RetryConfig
  stateFile?: string
}
