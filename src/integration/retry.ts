import { Pool } from "../core/pool.ts"
import type { RetryOutcome } from "../core/types.ts"

export const ROUND_TTL_MS = 30 * 60_000
export const MAX_ROUNDS = 512

export type AttemptMode = "rotate" | "pin"

export interface Round {
  failures: number
  nativeAttempt: number
  current?: string
  mode?: AttemptMode
  pending: boolean
  giveUp?: boolean
  retryAfterMs?: number
  waitUntil?: number
  lastAt: number
}

export function roundKey(sessionID: string, modelID: string): string {
  return `${sessionID}:${modelID}`
}

export function createRound(now = Date.now()): Round {
  return { failures: 0, nativeAttempt: 0, pending: false, lastAt: now }
}

export function resetRound(round: Round, now = Date.now()): void {
  round.failures = 0
  round.nativeAttempt = 0
  round.current = undefined
  round.mode = undefined
  round.pending = false
  round.giveUp = undefined
  round.retryAfterMs = undefined
  round.waitUntil = undefined
  round.lastAt = now
}

export function roundExpired(round: Round, now = Date.now(), ttl = ROUND_TTL_MS): boolean {
  return now - round.lastAt > ttl
}

export function trimRounds(rounds: Map<string, Round>, now = Date.now(), ttl = ROUND_TTL_MS): void {
  for (const [key, round] of rounds) {
    if (roundExpired(round, now, ttl)) rounds.delete(key)
  }
  while (rounds.size > MAX_ROUNDS) {
    const first = rounds.keys().next()
    if (first.done) return
    rounds.delete(first.value)
  }
}

export function retryAfterMs(headers: Headers | undefined, now = Date.now()): number | undefined {
  if (headers === undefined) return undefined

  const msRaw = headers.get("retry-after-ms")
  if (msRaw !== null && msRaw.trim() !== "") {
    const ms = Number(msRaw)
    if (Number.isFinite(ms) && ms >= 0) return Math.round(ms)
  }

  const raw = headers.get("retry-after")
  if (!raw || raw.trim() === "") return undefined

  const seconds = Number(raw)
  if (Number.isFinite(seconds)) return seconds > 0 ? Math.round(seconds * 1000) : undefined

  const at = Date.parse(raw)
  if (!Number.isFinite(at) || at <= now) return undefined
  return at - now
}

/** Next usable key for an attempt. `pin` keeps the failed key (transport errors); `rotate` advances. */
export function keyForAttempt(
  pool: Pool,
  current: string | undefined,
  mode: AttemptMode = "rotate",
  now = Date.now(),
): string | undefined {
  if (pool.size === 0) return undefined

  if (mode === "pin" && current !== undefined) {
    const entry = pool.view(now).find((item) => item.key === current)
    if (entry !== undefined && !entry.isolated && entry.cooldownMs === 0) return current
  }

  return pool.pick(current, now)
}

export interface DecisionState {
  pool: Pool
  key?: string
}

export interface DecisionResult {
  retry: boolean
  delay?: number
  rotate: boolean
  isolated: string[]
  usable: number
}

/**
 * Applies a policy outcome to the pool and reports the decision to hand back to the runtime.
 * A rotate request with no usable key left gives up instead of retrying the same dead pool.
 */
export function onRetryDecision(state: DecisionState, outcome: RetryOutcome, now = Date.now()): DecisionResult {
  state.pool.apply(outcome, state.key, now)
  const isolated = state.pool.isolatedKeys()
  const usable = state.pool.usable(now).length
  const rotate = outcome.rotate === true

  let retry = outcome.retry === true
  // Cooling keys become usable again after `delay`; only a fully isolated pool cannot recover.
  if (retry && rotate && state.pool.size > 0 && isolated.length === state.pool.size) retry = false

  return {
    retry,
    delay: outcome.delay,
    rotate,
    isolated,
    usable,
  }
}

export function keyIndex(pool: Pool, key: string | undefined): number | undefined {
  if (key === undefined) return undefined
  return pool.view().find((entry) => entry.key === key)?.index
}
