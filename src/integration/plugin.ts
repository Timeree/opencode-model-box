import type { Plugin } from "@opencode/plugin"
import type { Registration } from "@opencode/plugin/promise/registration"
import type {
  SessionHttpRequest,
  SessionHttpResponse,
  SessionModelRequest,
  SessionRetry,
} from "@opencode/plugin/promise/session"
import { mask, normalize } from "../core/config.ts"
import { dirPath, discover, groupByProvider, merge } from "../core/discover.ts"
import { Gate, QueueFullError, sleep, type GateOptions } from "../core/gate.ts"
import { captureShapes, writeKey } from "../core/headers.ts"
import { applyDiscoveredLimits, type LimitsFetch } from "../core/limits.ts"
import { describe, log } from "../core/log.ts"
import { Pool } from "../core/pool.ts"
import { decide } from "../core/policy.ts"
import { applyRequest, buildRequest, rewriteRequest } from "../core/request.ts"
import { readState, statePath, writeState } from "../core/state.ts"
import { trace } from "../core/trace.ts"
import type { NormalizedConfig, QueueOptions, RequestInput, ResolvedModel, RetryInput } from "../core/types.ts"
import { buildModels, buildProviderInfo, providerBaseURL } from "./model.ts"
import {
  createRound,
  keyForAttempt,
  keyIndex,
  onRetryDecision,
  resetRound,
  retryAfterMs,
  roundExpired,
  roundKey,
  trimRounds,
  type AttemptMode,
  type Round,
} from "./retry.ts"
import { installSkill, loadSkill, skillSummary } from "./skill.ts"
import { watchConfig, type WatchDelay, type Watcher, type WatchImpl } from "./watch.ts"

type Context = Plugin.Context
type Cleanup = Plugin.Cleanup

const MAX_SEEDS = 512

function headerPairs(headers: Headers): [string, string][] {
  const pairs: [string, string][] = []
  headers.forEach((value, name) => pairs.push([name, value]))
  return pairs
}

interface Seed {
  url: string
  method: string
  headers: [string, string][]
  body?: string
}

function trimSeeds(seeds: Map<string, Seed>): void {
  while (seeds.size > MAX_SEEDS) {
    const first = seeds.keys().next()
    if (first.done) return
    seeds.delete(first.value)
  }
}
interface Runtime {
  model: ResolvedModel
  pool: Pool
  poolID: string
  gate: Gate
}

export interface BoxTiming {
  now?: () => number
  sleep?: GateOptions["sleep"]
  random?: GateOptions["random"]
  fetch?: (request: Request) => Promise<Response>
}

function ownKeys(model: ResolvedModel): boolean {
  return model.spec.keys !== undefined || model.spec.apiKey !== undefined
}

function sameQueue(a: QueueOptions, b: QueueOptions): boolean {
  return (
    a.enabled === b.enabled &&
    a.limit === b.limit &&
    a.pauseMs === b.pauseMs &&
    a.intervalMs === b.intervalMs &&
    a.order === b.order &&
    a.concurrency === b.concurrency
  )
}

function handled(status: number): boolean {
  return status === 401 || status === 403 || status === 408 || status === 409 || status === 429 || status >= 500
}

async function jsonBody(request: Request): Promise<unknown> {
  if (request.method === "GET" || request.method === "HEAD") return undefined
  if (!request.headers.get("content-type")?.toLowerCase().includes("json")) return undefined
  try {
    const text = await request.clone().text()
    return text === "" ? undefined : JSON.parse(text)
  } catch {
    return undefined
  }
}

export class Box {
  normalized: NormalizedConfig
  readonly rounds = new Map<string, Round>()
  private readonly runtimes = new Map<string, Runtime>()
  private readonly pools = new Map<string, Pool>()
  private readonly file: string
  private readonly timing: BoxTiming
  private baseURL?: string
  private readonly warned = new Set<string>()
  private readonly rotates = new Map<string, number>()
  private readonly pins = new Set<string>()
  /** Pristine copies of each in-flight request body, so a plugin-side retry can resend it. */
  private readonly seeds = new Map<string, Seed>()
  private readonly failures = new Map<string, number>()
  private readonly queuedAt = new Map<string, number>()
  private readonly startedAt = new Map<string, number>()
  private readonly slots = new Set<string>()
  private readonly env: NodeJS.ProcessEnv
  private chain: Promise<void> = Promise.resolve()

  constructor(
    normalized: NormalizedConfig,
    env: NodeJS.ProcessEnv = process.env,
    stateFile?: string,
    timing: BoxTiming = {},
  ) {
    this.normalized = normalized
    this.file = stateFile ?? normalized.stateFile ?? statePath(env)
    this.env = env
    this.timing = timing
    this.apply(normalized)

    const state = readState(this.file)
    if (state === undefined) return
    for (const [poolID, pool] of this.pools) pool.load(state.isolated[poolID] ?? [])
  }

  /** Serialized so overlapping reloads cannot interleave runtimes/pools. */
  update = (normalized: NormalizedConfig): Promise<void> => {
    const run = this.chain.then(() => {
      this.apply(normalized)
    })
    this.chain = run.catch(() => {})
    return run
  }

  dispose = (): void => {
    this.rounds.clear()
    for (const runtime of this.runtimes.values()) runtime.gate.dispose()
    this.runtimes.clear()
    this.pools.clear()
  }

  modelRequest = (event: SessionModelRequest): void => {
    const runtime = this.runtimes.get(event.model.id)
    if (runtime === undefined) return
    const spec = runtime.model.spec
    if (spec.baseURL !== undefined) event.baseURL = spec.baseURL
    if (spec.headers !== undefined) {
      for (const [name, value] of Object.entries(spec.headers)) event.headers[name] = value
    }
  }

  httpRequest = async (event: SessionHttpRequest): Promise<void> => {
    const runtime = this.runtimes.get(event.model.id)
    if (runtime === undefined) return

    const id = `${roundKey(event.sessionID, event.model.id)}\u0000${event.kind}`
    const started = this.timing.now?.() ?? Date.now()
    this.queuedAt.set(id, started)

    let leased = false
    if (event.kind === "primary" && runtime.model.queue.enabled) {
      try {
        await runtime.gate.acquire()
        this.startedAt.set(id, this.timing.now?.() ?? Date.now())
        this.slots.add(id)
        leased = true
      } catch (error) {
        if (error instanceof QueueFullError) {
          this.markGiveUp(event)
          log(`model "${event.model.id}" queue full (${error.limit}) → give up`)
        }
        throw error
      }
    }

    try {

    const baseURL = runtime.model.spec.baseURL
    if (this.baseURL !== undefined && baseURL !== undefined) {
      event.request = rewriteRequest(event.request, this.baseURL, baseURL)
    }

    const key = await this.keyFor(event, runtime)
    if (key === undefined && runtime.pool.size > 0) {
      throw new Error(`model-box: no usable key left for "${event.model.id}"`)
    }

    if (key !== undefined) {
      const headers = event.request.headers
      const spec = runtime.model.spec
      if (spec.headers !== undefined) {
        for (const [name, value] of Object.entries(spec.headers)) {
          if (!headers.has(name)) headers.set(name, value)
        }
      }
      writeKey(headers, key, captureShapes(headers))
    }

    await this.runScript(event, runtime, key)

    {
      const id = `${roundKey(event.sessionID, event.model.id)}\u0000${event.kind}`
      const seed: Seed = {
        url: event.request.url,
        method: event.request.method,
        headers: headerPairs(event.request.headers),
      }
      const body = await event.request.clone().text().catch(() => undefined)
      if (body !== undefined && body !== "") seed.body = body
      this.seeds.delete(id)
      this.seeds.set(id, seed)
      trimSeeds(this.seeds)
    }
    } catch (error) {
      if (leased) this.releaseSlot(id, runtime)
      throw error
    }
  }

  private releaseSlot(counter: string, runtime: Runtime): void {
    if (!this.slots.delete(counter)) return
    runtime.gate.release()
  }

  /**
   * Owns retries: opencode's native loop hard-fails after ~11 attempts, so a retryable response is
   * re-fetched here and the successful response replaces `event.response`. Applies to every request
   * kind; only primary calls take a queue slot or pause the queue.
   */
  httpResponse = async (event: SessionHttpResponse): Promise<void> => {
    const runtime = this.runtimes.get(event.model.id)
    if (runtime === undefined) return

    const id = roundKey(event.sessionID, event.model.id)
    const primary = event.kind === "primary"
    const counter = `${id}\u0000${event.kind}`
    const now = (): number => this.timing.now?.() ?? Date.now()
    const sleepFn = this.timing.sleep ?? sleep
    const fetchFn = this.timing.fetch ?? fetch
    const route = `${event.model.providerID}/${event.model.id}`

    let round = this.rounds.get(id)
    if (round === undefined) {
      round = createRound(now())
      this.rounds.set(id, round)
    }

    let response = event.response
    let failures = this.failures.get(counter) ?? 0
    let elapsed = 0
    let delivered = false

    const deliver = (result: Response): void => {
      event.response = result
      delivered = true
    }

    try {
      // Headers are the end of the call for queue purposes: free the slot now, retries included.
      if (primary) this.releaseSlot(counter, runtime)

      for (;;) {
        round.lastAt = now()
        const status = response.status

        if (status >= 200 && status < 300) {
          if (primary) {
            this.rounds.delete(id)
            this.seeds.delete(id)
          }
          this.failures.delete(counter)
          elapsed = now() - (this.queuedAt.get(counter) ?? now())
          deliver(response)
          return
        }
        if (!handled(status)) {
          elapsed = now() - (this.queuedAt.get(counter) ?? now())
          deliver(response)
          return
        }
        if (status === 429 && runtime.model.queue.enabled) runtime.gate.pause()

        failures += 1
        this.failures.set(counter, failures)
        round.failures = failures

        const input: RetryInput = {
          sessionID: event.sessionID,
          providerID: event.model.providerID,
          modelID: event.model.id,
          attempt: failures,
          failures,
          status,
          type: `http.${status}`,
          message: response.statusText,
          retryAfterMs: retryAfterMs(response.headers),
          key: round.current,
          keyIndex: keyIndex(runtime.pool, round.current),
          pool: runtime.pool.view(now()),
        }

        const script = typeof runtime.model.spec.retry === "function" ? runtime.model.spec.retry : undefined
        const outcome = await decide(script, input, runtime.model.retry)
        const decision = onRetryDecision({ pool: runtime.pool, key: round.current }, outcome, now())
        if (outcome.isolate === true) this.persist(runtime.poolID)
        if (decision.isolated.length > 0) {
          log(`pool "${runtime.poolID}" isolated=${decision.isolated.map(mask).join(",")}`)
        }

        const queue = runtime.gate.view()
        const summary = `${route} ${event.kind} status=${status} attempt=${failures} key=${mask(round.current ?? "")} usable=${decision.usable} queue=${queue.pending} active=${queue.active} paused=${(queue.pausedMs / 1000).toFixed(1)}s`

        if (decision.retry !== true) {
          this.failures.delete(counter)
          if (primary) this.rounds.delete(id)
          log(`${summary} → give up`)
          elapsed = now() - (this.queuedAt.get(counter) ?? now())
          deliver(this.exhausted(status, failures, response))
          return
        }

        if (decision.rotate === false) this.pins.add(event.model.id)
        else this.rotateNext(event.model.id)

        const delay = Math.max(0, decision.delay ?? 0)
        log(`${summary} → retrying (attempt ${failures + 1}) in ${delay}ms ${decision.rotate === false ? "pin" : "rotate"}`)

        response.body?.cancel().catch(() => {})
        await sleepFn(delay)

        const seed = this.seeds.get(counter)
        if (seed === undefined) {
          elapsed = now() - (this.queuedAt.get(counter) ?? now())
          deliver(response)
          return
        }

        const picked = await this.keyFor(event as unknown as SessionHttpRequest, runtime)
        round = this.rounds.get(id) ?? round
        const next = new Request(seed.url, { method: seed.method, headers: seed.headers, body: seed.body })
        this.applyKey(next, runtime, picked)
        try {
          response = await fetchFn(next)
        } catch (error) {
          this.failures.delete(counter)
          if (primary) this.rounds.delete(id)
          log(`${summary} → refetch failed: ${describe(error)}`)
          elapsed = now() - (this.queuedAt.get(counter) ?? now())
          deliver(this.exhausted(response.status, failures, response))
          return
        }
      }
    } finally {
      const wait = (this.startedAt.get(counter) ?? this.queuedAt.get(counter) ?? 0) - (this.queuedAt.get(counter) ?? 0)
      this.queuedAt.delete(counter)
      this.startedAt.delete(counter)
      this.releaseSlot(counter, runtime)
      trace(event.model.id, failures, elapsed, wait, this.env)
    }
  }

  /**
   * A 429/5xx that survived the ladder must not re-enter opencode's own retry loop, which hard-fails
   * after ~11 attempts. It is rewritten to a plain non-retryable error that still names the cause.
   */
  private exhausted(status: number, attempts: number, original: Response): Response {
    if (status !== 429 && status < 500) return original
    original.body?.cancel().catch(() => {})
    const response = new Response(
      JSON.stringify({
        error: {
          message: `model-box: retries exhausted after ${attempts} attempts (upstream status ${status})`,
          type: "model_box_exhausted",
        },
      }),
      { status: 422, headers: { "content-type": "application/json" } },
    )
    return response
  }

  retry = (event: SessionRetry): void => {
    if (this.runtimes.get(event.model.id) === undefined) return

    const id = roundKey(event.sessionID, event.model.id)
    const round = this.rounds.get(id)
    if (round?.giveUp === true) {
      this.rounds.delete(id)
      event.decision = { retry: false }
      log(`${event.model.providerID}/${event.model.id} queue full → give up`)
      return
    }

    const status = event.error.status
    const probe = `${event.error.type} ${event.error.message} ${event.error.response?.body ?? ""}`
    const rate = status === 429 || /tpm|rpm|rate.?limit|too many requests|429/i.test(probe)
    const ours =
      rate ||
      (status !== undefined && (status === 401 || status === 403 || status === 408 || status === 409 || status >= 500))
    // Transport/timeout and anything we did not retry stay with the runtime's own policy.
    if (!ours) return

    event.decision = { retry: false }
  }

  private apply(next: NormalizedConfig): void {
    const runtimes = new Map<string, Runtime>()
    const pools = new Map<string, Pool>()

    for (const model of next.models.values()) {
      const poolID = ownKeys(model) ? `model:${model.spec.id}` : model.poolKey
      let pool = pools.get(poolID)
      if (pool === undefined) {
        pool = this.pools.get(poolID) ?? new Pool(model.keys)
        pool.replace(model.keys)
        pools.set(poolID, pool)
      }

      const previous = this.runtimes.get(model.spec.id)
      let gate: Gate
      if (previous !== undefined && sameQueue(previous.model.queue, model.queue)) {
        gate = previous.gate
      } else {
        previous?.gate.dispose()
        gate = new Gate({ modelID: model.spec.id, ...model.queue, ...this.timing })
      }

      runtimes.set(model.spec.id, { model, pool, poolID, gate })
    }

    for (const [id, runtime] of this.runtimes) {
      if (!runtimes.has(id)) runtime.gate.dispose()
    }

    this.runtimes.clear()
    for (const [id, runtime] of runtimes) this.runtimes.set(id, runtime)
    this.pools.clear()
    for (const [id, pool] of pools) this.pools.set(id, pool)

    this.normalized = next
    this.baseURL = providerBaseURL(next)
  }

  /** Forces the next attempt for the model onto a different key. */
  private rotateNext(modelID: string): void {
    this.rotates.set(modelID, (this.rotates.get(modelID) ?? 0) + 1)
  }

  private applyKey(request: Request, runtime: Runtime, key: string | undefined): void {
    const spec = runtime.model.spec
    if (spec.headers !== undefined) {
      for (const [name, value] of Object.entries(spec.headers)) {
        if (!request.headers.has(name)) request.headers.set(name, value)
      }
    }
    if (key !== undefined) writeKey(request.headers, key, captureShapes(request.headers))
  }

  private markGiveUp(event: SessionHttpRequest): void {
    const id = roundKey(event.sessionID, event.model.id)
    const round = this.rounds.get(id) ?? createRound()
    round.giveUp = true
    this.rounds.set(id, round)
  }

  /** Waits out a cooling pool instead of sending a request without a key. */
  private async keyFor(event: SessionHttpRequest, runtime: Runtime): Promise<string | undefined> {
    let key = this.pickKey(event, runtime)
    if (key !== undefined || runtime.pool.size === 0) return key

    const now = this.timing.now?.() ?? Date.now()
    const wait = runtime.pool.nextReadyMs(now)
    if (wait === undefined) return undefined

    await (this.timing.sleep ?? sleep)(Math.min(wait, 30_000))
    key = this.pickKey(event, runtime)
    return key
  }

  private pickKey(event: SessionHttpRequest, runtime: Runtime): string | undefined {
    const now = Date.now()
    const id = roundKey(event.sessionID, event.model.id)
    let round = this.rounds.get(id)

    if (event.kind !== "primary") {
      return keyForAttempt(runtime.pool, round?.current, "rotate", now)
    }

    if (round === undefined || roundExpired(round, now)) {
      round = createRound(now)
      this.rounds.set(id, round)
      trimRounds(this.rounds, now)
    }

    const modelID = event.model.id
    const rotates = this.rotates.get(modelID) ?? 0
    let mode: AttemptMode = "rotate"
    if (rotates > 0) {
      this.rotates.set(modelID, rotates - 1)
    } else if (this.pins.has(modelID) && round.current !== undefined) {
      this.pins.delete(modelID)
      mode = "pin"
    } else {
      resetRound(round, now)
    }

    const key = keyForAttempt(runtime.pool, round.current, mode, now)
    round.current = key
    round.lastAt = now
    return key
  }

  private async runScript(
    event: SessionHttpRequest,
    runtime: Runtime,
    key: string | undefined,
  ): Promise<void> {
    const spec = runtime.model.spec
    const script = spec.request
    if (script === undefined) return

    const round = this.rounds.get(roundKey(event.sessionID, event.model.id))
    const input: RequestInput = {
      sessionID: event.sessionID,
      providerID: event.model.providerID,
      modelID: event.model.id,
      upstreamID: spec.model ?? spec.id,
      kind: event.kind,
      request: event.request,
      key,
      attempt: (round?.failures ?? 0) + 1,
      pool: runtime.pool.view(),
      headers: new Headers(event.request.headers),
      body: await jsonBody(event.request),
      state: {},
    }

    const applied = await applyRequest(script, input)
    if (applied.response !== undefined) {
      if (!this.warned.has(spec.id)) {
        this.warned.add(spec.id)
        log(
          `model "${spec.id}" request script returned a Response; http.request cannot short-circuit this runtime, ignoring it`,
        )
      }
      event.request = buildRequest(input)
      return
    }

    if (applied.request !== undefined) event.request = applied.request
  }

  private persist(poolID: string): void {
    const pool = this.pools.get(poolID)
    if (pool === undefined) return
    const state = readState(this.file) ?? { version: 1 as const, isolated: {} }
    state.isolated[poolID] = pool.isolatedKeys()
    writeState(state, this.file)
  }
}

export interface SetupOptions {
  env?: NodeJS.ProcessEnv
  dir?: string
  stateFile?: string
  skillPaths?: string[]
  timing?: BoxTiming
  watch?: boolean
  delayMs?: number
  watchImpl?: WatchImpl
  watchDelay?: WatchDelay
  limitsFetch?: LimitsFetch
  signal?: AbortSignal
}

export async function setup(ctx: Context, options: SetupOptions = {}): Promise<Cleanup> {
  const env = options.env ?? process.env
  const dir = options.dir ?? dirPath(env)
  const skill = loadSkill(options.skillPaths)
  const registrations: Registration[] = [await installSkill(ctx, skill)]

  const boxes = new Map<string, Box>()
  const hookGroups = new Map<string, Registration[]>()
  let watcher: Watcher | undefined

  /** Groups configs per provider, then normalizes and size-probes each group. */
  const load = async (strict: boolean): Promise<Map<string, NormalizedConfig>> => {
    const configs = await discover(dir, { strict })
    const next = new Map<string, NormalizedConfig>()
    for (const [providerID, group] of groupByProvider(configs)) {
      const normalized = await normalize(merge(group), env)
      await applyDiscoveredLimits(normalized, { fetch: options.limitsFetch, signal: options.signal })
      if (normalized.provider.activation === "disabled" || normalized.models.size === 0) continue
      next.set(providerID, normalized)
    }
    return next
  }

  const registerHooks = async (box: Box, providerID: string): Promise<Registration[]> => [
    await ctx.session.hook("model.request", box.modelRequest, { providerID }),
    await ctx.session.hook("http.request", box.httpRequest, { providerID }),
    await ctx.session.hook("http.response", box.httpResponse, { providerID }),
    await ctx.session.hook("retry", box.retry, { providerID }),
  ]

  const sync = async (next: Map<string, NormalizedConfig>): Promise<void> => {
    for (const [providerID, box] of [...boxes]) {
      if (next.has(providerID)) continue
      box.dispose()
      boxes.delete(providerID)
      for (const registration of hookGroups.get(providerID) ?? []) {
        await registration.dispose().catch(() => {})
      }
      hookGroups.delete(providerID)
    }

    for (const [providerID, normalized] of next) {
      const existing = boxes.get(providerID)
      if (existing !== undefined) {
        await existing.update(normalized)
        continue
      }
      const box = new Box(normalized, env, options.stateFile, options.timing)
      boxes.set(providerID, box)
      hookGroups.set(providerID, await registerHooks(box, providerID))
      log(`provider ${providerID}: ${normalized.models.size} model(s)`)
    }
  }

  await sync(await load(false))

  const known = new Set<string>()
  registrations.push(
    await ctx.provider.transform((editor) => {
      const active = new Set(boxes.keys())
      for (const providerID of known) {
        if (!active.has(providerID) && editor.get(providerID) !== undefined) editor.remove(providerID)
      }
      for (const [providerID, box] of boxes) {
        if (editor.get(providerID) !== undefined) editor.remove(providerID)
        editor.add({ info: buildProviderInfo(box.normalized), models: buildModels(box.normalized) })
      }
      known.clear()
      for (const providerID of active) known.add(providerID)
    }),
  )

  log(`providers: ${boxes.size}; skill ${skillSummary(skill)}`)

  if (options.watch !== false) {
    watcher = watchConfig(
      dir,
      async () => {
        const next = await load(true)
        await sync(next)
        await ctx.provider.reload()
        await ctx.model.reload()
        const models = [...next.values()].reduce((total, config) => total + config.models.size, 0)
        log(`config reloaded: ${next.size} provider(s), ${models} model(s)`)
      },
      { delayMs: options.delayMs, watchImpl: options.watchImpl, delay: options.watchDelay },
    )
  }

  return async () => {
    watcher?.close()
    for (const registration of registrations.reverse()) await registration.dispose().catch(() => {})
    for (const group of hookGroups.values()) {
      for (const registration of group) await registration.dispose().catch(() => {})
    }
    for (const box of boxes.values()) box.dispose()
  }
}
