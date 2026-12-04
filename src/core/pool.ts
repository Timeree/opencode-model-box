import type { KeyState, QueueOrder, RetryOutcome } from "./types.ts"

export interface PoolOptions {
  order?: QueueOrder
  random?: () => number
}

export class Pool {
  private list: string[]
  private order: QueueOrder
  private readonly random: () => number
  private readonly positions = new Map<string, number>()
  private readonly isolated = new Set<string>()
  private readonly until = new Map<string, number>()
  private cursor = -1

  constructor(keys: string[], options: PoolOptions = {}) {
    this.list = [...new Set(keys)]
    this.list.forEach((key, index) => this.positions.set(key, index))
    this.order = options.order ?? "fifo"
    this.random = options.random ?? Math.random
  }

  get size(): number {
    return this.list.length
  }

  keys(): string[] {
    return [...this.list]
  }

  has(key: string): boolean {
    return this.positions.has(key)
  }

  usable(now = Date.now()): string[] {
    return this.list.filter((key) => this.ready(key, now))
  }

  pick(from?: string, now = Date.now()): string | undefined {
    const total = this.list.length
    if (total === 0) return undefined

    if (this.order === "random") {
      const ready = this.list.filter((key) => this.ready(key, now))
      const candidates = from === undefined ? ready : ready.filter((key) => key !== from)
      const pool = candidates.length > 0 ? candidates : ready
      if (pool.length === 0) return undefined
      return pool[Math.floor(this.random() * pool.length)]
    }

    const base = from === undefined ? this.cursor : this.positions.get(from)
    const start = (((base ?? -1) + 1) % total + total) % total

    for (let step = 0; step < total; step += 1) {
      const index = (start + step) % total
      const key = this.list[index]
      if (!this.ready(key, now)) continue
      this.cursor = index
      return key
    }

    return undefined
  }

  cool(key: string, ms: number, now = Date.now()): void {
    if (!this.has(key)) return
    const target = now + Math.max(0, ms)
    this.until.set(key, Math.max(this.until.get(key) ?? 0, target))
  }

  /** Milliseconds until the soonest usable key: 0 if one is ready, undefined if all are isolated. */
  nextReadyMs(now = Date.now()): number | undefined {
    let best: number | undefined
    for (const key of this.list) {
      if (this.isolated.has(key)) continue
      const at = this.until.get(key) ?? 0
      if (at <= now) return 0
      const wait = at - now
      best = best === undefined ? wait : Math.min(best, wait)
    }
    return best
  }

  isolate(key: string): void {
    if (this.has(key)) this.isolated.add(key)
  }

  restore(key: string): void {
    this.isolated.delete(key)
    this.until.delete(key)
  }

  view(now = Date.now()): KeyState[] {
    return this.list.map((key, index) => {
      const isolated = this.isolated.has(key)
      return {
        key,
        index,
        isolated,
        cooldownMs: isolated ? Infinity : Math.max(0, (this.until.get(key) ?? 0) - now),
      }
    })
  }

  apply(outcome: RetryOutcome, key?: string, now = Date.now()): void {
    if (key === undefined || !this.has(key)) return
    if (outcome.isolate) {
      this.isolate(key)
      return
    }
    if (outcome.coolMs !== undefined && outcome.coolMs > 0) this.cool(key, outcome.coolMs, now)
  }

  load(isolated: string[]): void {
    for (const key of isolated) this.isolate(key)
  }

  /** Swap the key list per new config, keeping isolation/cooldown state of surviving keys. */
  replace(keys: string[], order?: QueueOrder): void {
    this.list = [...new Set(keys)]
    this.positions.clear()
    this.list.forEach((key, index) => this.positions.set(key, index))
    for (const key of [...this.isolated]) {
      if (!this.positions.has(key)) this.isolated.delete(key)
    }
    for (const key of this.until.keys()) {
      if (!this.positions.has(key)) this.until.delete(key)
    }
    this.cursor = -1
    if (order !== undefined) this.order = order
  }

  isolatedKeys(): string[] {
    return this.list.filter((key) => this.isolated.has(key))
  }

  private ready(key: string, now: number): boolean {
    return !this.isolated.has(key) && (this.until.get(key) ?? 0) <= now
  }
}
