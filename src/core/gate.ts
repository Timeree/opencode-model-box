export const QUEUE = {
  enabled: true,
  limit: 100,
  pauseMs: 5_000,
  intervalMs: 500,
  order: "fifo",
  concurrency: 1,
} as const

const HOLD_MS = 2 * 60_000

export type Sleep = (ms: number, signal?: AbortSignal) => Promise<void>
export type GateOrder = "fifo" | "random"

export interface GateOptions {
  modelID: string
  limit?: number
  pauseMs?: number
  intervalMs?: number
  order?: GateOrder
  concurrency?: number
  holdMs?: number
  now?: () => number
  sleep?: Sleep
  random?: () => number
}

export interface GateView {
  pending: number
  pausedMs: number
  nextReleaseMs: number
  active: number
}

interface Waiter {
  resolve: (at: number) => void
  reject: (error: unknown) => void
}

export class QueueFullError extends Error {
  readonly modelID: string
  readonly limit: number

  constructor(modelID: string, limit: number) {
    super(`model-box: queue full (${limit}) for "${modelID}"`)
    this.name = "QueueFullError"
    this.modelID = modelID
    this.limit = limit
  }
}

function abortReason(signal: AbortSignal): unknown {
  return signal.reason ?? new DOMException("This operation was aborted", "AbortError")
}

export function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    if (signal?.aborted === true) {
      reject(abortReason(signal))
      return
    }

    const cleanup = (): void => signal?.removeEventListener("abort", onAbort)
    const onAbort = (): void => {
      clearTimeout(timer)
      cleanup()
      reject(signal === undefined ? new Error("aborted") : abortReason(signal))
    }
    const timer = setTimeout(() => {
      cleanup()
      resolve()
    }, Math.max(0, ms))

    signal?.addEventListener("abort", onAbort, { once: true })
  })
}

/**
 * Per-model gate: one request in flight at a time, released by `release()` when the call is over.
 * Releases are spaced by `intervalMs`; `pause()` (429) shifts the whole line. `order: "random"` picks
 * a survivor per release instead of the arrival head.
 */
export class Gate {
  readonly modelID: string
  readonly limit: number
  readonly pauseMs: number
  readonly intervalMs: number
  readonly order: GateOrder
  readonly concurrency: number
  readonly holdMs: number

  private readonly queue: Waiter[] = []
  private readonly now: () => number
  private readonly sleep: Sleep
  private readonly random: () => number
  private readonly stop = new AbortController()
  private nextRelease = 0
  private pausedUntil = 0
  private active = 0
  private hold?: ReturnType<typeof setTimeout>
  private serving = false
  private scheduled = false
  private closed = false

  constructor(options: GateOptions) {
    this.modelID = options.modelID
    this.limit = options.limit ?? QUEUE.limit
    this.pauseMs = options.pauseMs ?? QUEUE.pauseMs
    this.intervalMs = options.intervalMs ?? QUEUE.intervalMs
    this.order = options.order ?? QUEUE.order
    this.concurrency = Math.max(1, options.concurrency ?? QUEUE.concurrency)
    this.holdMs = options.holdMs ?? HOLD_MS
    this.now = options.now ?? Date.now
    this.sleep = options.sleep ?? sleep
    this.random = options.random ?? Math.random
  }

  acquire(signal?: AbortSignal): Promise<number> {
    if (this.closed) return Promise.reject(new Error(`model-box: gate for "${this.modelID}" closed`))
    if (signal?.aborted === true) return Promise.reject(abortReason(signal))
    if (this.queue.length >= this.limit) return Promise.reject(new QueueFullError(this.modelID, this.limit))

    return new Promise<number>((resolve, reject) => {
      let detach = (): void => {}
      const waiter: Waiter = {
        resolve: (at) => {
          detach()
          resolve(at)
        },
        reject: (error) => {
          detach()
          reject(error)
        },
      }

      if (signal !== undefined) {
        const onAbort = (): void => {
          const index = this.queue.indexOf(waiter)
          if (index >= 0) this.queue.splice(index, 1)
          waiter.reject(abortReason(signal))
        }
        signal.addEventListener("abort", onAbort, { once: true })
        detach = () => signal.removeEventListener("abort", onAbort)
      }

      this.queue.push(waiter)
      this.schedule()
    })
  }

  /** Frees the in-flight slot and lets the next waiter through. Safe to call once per acquire. */
  release(): void {
    if (this.active === 0) return
    this.active -= 1
    if (this.active === 0 && this.hold !== undefined) {
      clearTimeout(this.hold)
      this.hold = undefined
    }
    this.schedule()
  }

  pause(ms = this.pauseMs): void {
    const pausedUntil = this.now() + Math.max(0, ms)
    this.pausedUntil = Math.max(this.pausedUntil, pausedUntil)
    this.nextRelease = Math.max(this.nextRelease, this.pausedUntil)
    this.schedule()
  }

  view(now = this.now()): GateView {
    return {
      pending: this.queue.length,
      pausedMs: Math.max(0, this.pausedUntil - now),
      nextReleaseMs: Math.max(0, this.nextRelease - now),
      active: this.active,
    }
  }

  dispose(): void {
    if (this.closed) return
    this.closed = true
    this.stop.abort()
    for (const waiter of this.queue.splice(0)) {
      waiter.reject(new Error(`model-box: gate for "${this.modelID}" closed`))
    }
  }

  private take(): Waiter | undefined {
    if (this.queue.length === 0) return undefined
    if (this.order === "fifo") return this.queue.shift()

    const index = Math.min(this.queue.length - 1, Math.max(0, Math.floor(this.random() * this.queue.length)))
    return this.queue.splice(index, 1)[0]
  }

  private schedule(): void {
    if (this.scheduled) return
    this.scheduled = true
    queueMicrotask(() => {
      this.scheduled = false
      void this.run()
    })
  }

  private async run(): Promise<void> {
    if (this.serving || this.closed) return
    this.serving = true

    try {
      while (!this.closed && this.active < this.concurrency && this.queue.length > 0) {
        const now = this.now()
        const wait = Math.max(this.nextRelease, this.pausedUntil) - now
        if (wait > 0) {
          await this.sleep(wait, this.stop.signal)
          continue
        }

        const waiter = this.take()
        if (waiter === undefined) break
        this.active += 1
        this.nextRelease = now + this.intervalMs
        if (this.hold === undefined) {
          this.hold = setTimeout(() => {
            this.hold = undefined
            while (this.active > 0) this.release()
          }, this.holdMs)
          this.hold.unref?.()
        }
        waiter.resolve(now)
      }
    } catch (error) {
      // `dispose` already rejected the waiters; any other sleep failure must not leave them hanging.
      if (!this.closed) {
        for (const waiter of this.queue.splice(0)) waiter.reject(error)
      }
    } finally {
      this.serving = false
    }
  }
}
