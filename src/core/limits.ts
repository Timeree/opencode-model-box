import { log } from "./log.ts"
import type { NormalizedConfig } from "./types.ts"

const TIMEOUT_MS = 4000
const MAX_CONTEXT = 10_000_000
const MIN_CONTEXT = 1_024

const CONTEXT_KEYS = [
  "context_length",
  "context_window",
  "contextWindow",
  "contextLength",
  "max_context",
  "maxContext",
  "max_input_tokens",
  "maxInputTokens",
  "input_token_limit",
  "prompt_token_limit",
  "context",
]
const OUTPUT_KEYS = [
  "max_output_tokens",
  "maxOutputTokens",
  "max_completion_tokens",
  "maxCompletionTokens",
  "output_token_limit",
  "output",
  "max_tokens",
]
const NESTED = ["meta", "capabilities", "limits", "top_provider", "properties", "model_config"]

export type LimitsFetch = (input: { url: string; headers: Record<string, string>; signal: AbortSignal }) => Promise<Response>

export interface DiscoveredLimits {
  context?: number
  output?: number
}

const SUFFIX: Record<string, number> = { k: 1_000, m: 1_000_000 }

function parse(value: unknown): number | undefined {
  if (typeof value === "number" && Number.isFinite(value)) return Math.floor(value)
  if (typeof value !== "string") return undefined
  const match = /^(\d+(?:\.\d+)?)\s*([km])?$/i.exec(value.trim())
  if (match === null) return undefined
  return Math.floor(Number(match[1]) * (match[2] ? SUFFIX[match[2].toLowerCase()] : 1))
}

function number(value: unknown, min = MIN_CONTEXT): number | undefined {
  const parsed = parse(value)
  return parsed !== undefined && parsed >= min && parsed <= MAX_CONTEXT ? parsed : undefined
}

function find(record: Record<string, unknown>, keys: readonly string[], min = MIN_CONTEXT): number | undefined {
  for (const key of keys) {
    const value = number(record[key], min)
    if (value !== undefined) return value
  }
  for (const name of NESTED) {
    const nested = record[name]
    if (nested !== null && typeof nested === "object" && !Array.isArray(nested)) {
      for (const key of keys) {
        const value = number((nested as Record<string, unknown>)[key], min)
        if (value !== undefined) return value
      }
    }
  }
  return undefined
}

function entryFor(data: unknown, modelID: string): Record<string, unknown> | undefined {
  if (!Array.isArray(data)) return undefined
  const models = data.filter(
    (item): item is Record<string, unknown> => item !== null && typeof item === "object" && !Array.isArray(item),
  )
  const match = models.find((item) => {
    const id = item.id
    return typeof id === "string" && (id === modelID || id.split("/").pop() === modelID.split("/").pop())
  })
  return match ?? (models.length === 1 ? models[0] : undefined)
}

export async function fetchModelLimits(
  input: { baseURL: string; key?: string; modelID: string; fetch?: LimitsFetch; signal?: AbortSignal },
): Promise<DiscoveredLimits> {
  const { baseURL, key, modelID } = input
  const fetchFn = input.fetch ?? ((request) => fetch(request.url, { headers: request.headers, signal: request.signal }))
  const url = `${baseURL.replace(/\/+$/, "")}/models`
  const headers: Record<string, string> = { accept: "application/json" }
  if (key !== undefined && key !== "") headers.authorization = `Bearer ${key}`

  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), TIMEOUT_MS)
  const onAbort = (): void => controller.abort()
  input.signal?.addEventListener("abort", onAbort, { once: true })

  try {
    const response = await fetchFn({ url, headers, signal: controller.signal })
    if (!response.ok) return {}

    const payload: unknown = await response.json()
    const record = payload !== null && typeof payload === "object" ? (payload as Record<string, unknown>) : {}
    const entry = entryFor(record.data ?? record.models, modelID)
    if (entry === undefined) return {}

    return {
      context: find(entry, CONTEXT_KEYS),
      output: find(entry, OUTPUT_KEYS, 1),
    }
  } catch {
    return {}
  } finally {
    clearTimeout(timer)
    input.signal?.removeEventListener("abort", onAbort)
  }
}

/**
 * Fills limits left unset in scripts from the provider's /models endpoint. Explicit values always
 * win, failures are non-fatal: a broken endpoint keeps the compile-time defaults.
 */
const CACHE_TTL_MS = 10 * 60_000
const cache = new Map<string, { at: number; value: DiscoveredLimits }>()

export async function applyDiscoveredLimits(
  config: NormalizedConfig,
  options: { fetch?: LimitsFetch; signal?: AbortSignal } = {},
): Promise<void> {
  const jobs: Promise<void>[] = []

  for (const model of config.models.values()) {
    const baseURL = model.spec.baseURL
    if (baseURL === undefined) continue
    const needContext = model.spec.limit?.context === undefined
    const needOutput = model.spec.limit?.output === undefined
    if (!needContext && !needOutput) continue

    const cacheKey = `${baseURL}\0${model.spec.model ?? model.spec.id}`
    const hit = cache.get(cacheKey)
    const pending =
      hit !== undefined && Date.now() - hit.at < CACHE_TTL_MS
        ? Promise.resolve(hit.value)
        : fetchModelLimits({
            baseURL,
            key: model.keys[0],
            modelID: model.spec.model ?? model.spec.id,
            fetch: options.fetch,
            signal: options.signal,
          }).then((value) => {
            cache.set(cacheKey, { at: Date.now(), value })
            return value
          })

    jobs.push(
      pending.then((found) => {
        const changes: string[] = []
        if (needContext && found.context !== undefined) {
          model.limit.context = found.context
          changes.push(`context=${found.context}`)
        }
        if (needOutput && found.output !== undefined) {
          model.limit.output = found.output
          changes.push(`output=${found.output}`)
        }
        if (changes.length > 0) log(`model "${model.spec.id}" auto limits: ${changes.join(" ")}`)
      }),
    )
  }

  await Promise.all(jobs)
}
