import { describe, log } from "./log.ts"
import type { LadderTier, ModelSpec, RetryConfig, RetryInput, RetryOutcome, RetryScript } from "./types.ts"

export const RETRY = {
  maxAttempts: 12,
  baseMs: 1_000,
  factor: 1.6,
  capMs: 120_000,
} as const

const INVALID = new Set([400, 404, 422])
const AUTH = new Set([401, 403])
const TRANSPORT = new Set(["provider.transport", "provider.timeout", "APICallError"])

export type RetrySelector = RetryScript | ModelSpec | undefined

export function pickScript(selector: RetrySelector, config: RetryConfig = {}): RetryScript | undefined {
  if (typeof selector === "function") return selector
  return selector?.retry ?? config.script
}

/** Delay for the 1-based attempt, or `undefined` once the ladder is exhausted. */
export function ladderDelay(ladder: LadderTier[] | undefined, attempt: number): number | undefined {
  if (ladder === undefined || ladder.length === 0) return undefined

  let index = Math.max(1, Math.trunc(attempt)) - 1
  for (const tier of ladder) {
    if (index < tier.times) {
      const delay = tier.baseMs + (tier.stepMs ?? 0) * index
      return tier.capMs === undefined ? delay : Math.min(delay, tier.capMs)
    }
    index -= tier.times
  }
  return undefined
}

export function backoff(failures: number, config: RetryConfig = {}): number {
  const base = config.baseMs ?? RETRY.baseMs
  const factor = config.factor ?? RETRY.factor
  const cap = config.capMs ?? RETRY.capMs
  const exponent = Math.max(1, failures) - 1
  return Math.round(Math.min(cap, base * factor ** exponent))
}

export function defaultPolicy(config: RetryConfig = {}): RetryScript {
  const maxAttempts = config.maxAttempts ?? RETRY.maxAttempts

  return (input) => {
    const failures = Math.max(1, input.failures)
    const status = input.status
    const ladder = config.ladder
    let laddered = false
    let outcome: RetryOutcome

    if ((status !== undefined && INVALID.has(status)) || input.type === "provider.invalid-request") {
      outcome = { retry: false }
    } else if (status !== undefined && AUTH.has(status)) {
      outcome = { retry: true, delay: 0, rotate: true, isolate: true }
    } else if (status === 429) {
      const delay = ladderDelay(ladder, input.attempt)
      if (ladder !== undefined && ladder.length > 0 && delay === undefined) {
        outcome = { retry: false }
      } else if (delay !== undefined) {
        laddered = true
        outcome = { retry: true, delay, rotate: true, coolMs: delay }
      } else {
        const fallback = backoff(failures, config)
        const fallbackDelay = config.retryAfter === false ? fallback : (input.retryAfterMs ?? fallback)
        outcome = { retry: true, delay: fallbackDelay, rotate: true, coolMs: fallbackDelay }
      }
    } else if (status !== undefined && status >= 500 && status < 600) {
      const delay = backoff(failures, config)
      outcome = { retry: true, delay, rotate: true, coolMs: delay }
    } else if (status === undefined && input.type !== undefined && TRANSPORT.has(input.type)) {
      outcome = { retry: true, delay: 0, rotate: false }
    } else {
      outcome = { retry: true, delay: backoff(failures, config) }
    }

    if (!laddered && outcome.retry && input.attempt >= maxAttempts) return { retry: false }
    return outcome
  }
}

export async function decide(
  selector: RetrySelector,
  input: RetryInput,
  config: RetryConfig = {},
): Promise<RetryOutcome> {
  const script = pickScript(selector, config)
  let outcome: RetryOutcome | undefined

  if (script !== undefined) {
    try {
      outcome = await script(input)
    } catch (error) {
      log(`retry script failed, using default policy: ${describe(error)}`)
    }
  }

  outcome ??= await defaultPolicy(config)(input)

  const next: RetryOutcome = { ...outcome, retry: outcome.retry === true }
  if (next.delay !== undefined) {
    next.delay = Math.min(Math.max(0, next.delay), config.capMs ?? RETRY.capMs)
  }
  return next
}
