import { existsSync, watch as fsWatch } from "node:fs"
import path from "node:path"
import { describe, log } from "../core/log.ts"

export type WatchEvent = "rename" | "change"
export type WatchCallback = (event: WatchEvent, filename: string | null) => void
export type WatchImpl = (target: string, callback: WatchCallback) => { close: () => void }
export type WatchDelay = (ms: number, signal: AbortSignal) => Promise<void>

export interface WatchOptions {
  delayMs?: number
  delay?: WatchDelay
  watchImpl?: WatchImpl
}

export interface Watcher {
  close: () => void
}

const DEBOUNCE_MS = 300

function timerDelay(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    if (signal.aborted) return reject(new Error("aborted"))

    const cleanup = (): void => signal.removeEventListener("abort", onAbort)
    const onAbort = (): void => {
      clearTimeout(timer)
      cleanup()
      reject(new Error("aborted"))
    }
    const timer = setTimeout(() => {
      cleanup()
      resolve()
    }, Math.max(0, ms))

    signal.addEventListener("abort", onAbort, { once: true })
  })
}

export const nodeWatch: WatchImpl = (target, callback) => {
  try {
    const watcher = fsWatch(target, { persistent: false }, (event, filename) => {
      callback(event as WatchEvent, typeof filename === "string" ? filename : null)
    })
    watcher.on("error", () => {})
    return { close: () => watcher.close() }
  } catch {
    return { close: () => {} }
  }
}

function ignored(name: string | null): boolean {
  return name !== null && (name.startsWith(".") || name.endsWith(".tmp"))
}

/**
 * Non-recursive watcher for the model-box directory. Falls back to the parent while the directory
 * does not exist, so creating it later still triggers a reload. Events are debounced.
 */
export function watchConfig(
  dir: string,
  onChange: () => void | Promise<void>,
  options: WatchOptions = {},
): Watcher {
  const delayMs = options.delayMs ?? DEBOUNCE_MS
  const delay = options.delay ?? timerDelay
  const watchImpl = options.watchImpl ?? nodeWatch
  const parent = path.dirname(dir)
  const base = path.basename(dir)

  let closed = false
  let version = 0
  let target: string | undefined
  let handle: { close: () => void } | undefined
  let pending: AbortController | undefined

  const attach = (): void => {
    if (closed) return
    const next = existsSync(dir) ? dir : parent
    if (next === target) return
    handle?.close()
    target = next
    handle = watchImpl(next, (_event, filename) => {
      if (closed) return
      if (ignored(filename)) return
      if (target === parent && filename !== null && filename !== base) return
      attach()
      version += 1
      pending?.abort()
      const controller = new AbortController()
      pending = controller
      void fire(version, controller)
    })
  }

  const fire = async (token: number, controller: AbortController): Promise<void> => {
    try {
      await delay(delayMs, controller.signal)
    } catch {
      return
    }
    if (closed || controller.signal.aborted || token !== version) return
    pending = undefined
    try {
      await onChange()
    } catch (error) {
      log(`config reload failed: ${describe(error)}`)
    }
  }

  attach()

  return {
    close: () => {
      if (closed) return
      closed = true
      version += 1
      pending?.abort()
      pending = undefined
      handle?.close()
      handle = undefined
    },
  }
}
