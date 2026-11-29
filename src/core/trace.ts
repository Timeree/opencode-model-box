import { appendFileSync, mkdirSync } from "node:fs"
import { homedir } from "node:os"
import path from "node:path"

/** `MODEL_BOX_LOG=off` disables; any other value is the directory. */
export function traceDir(env: Record<string, string | undefined> = process.env): string | undefined {
  const value = env.MODEL_BOX_LOG?.trim()
  if (value === "off") return undefined
  if (value) return value
  const state = env.XDG_STATE_HOME?.trim() || path.join(homedir(), ".local", "state")
  return path.join(state, "opencode", "model-box")
}

/** Appends retry count, elapsed seconds, queue wait and upstream time to `<month>/<modelID>.log`. */
export function trace(
  modelID: string,
  retries: number,
  elapsedMs: number,
  waitMs: number,
  env: Record<string, string | undefined> = process.env,
): void {
  const dir = traceDir(env)
  if (dir === undefined) return
  const now = new Date()
  const month = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, "0")}`
  const file = path.join(dir, month, `${modelID}.log`)
  try {
    mkdirSync(path.dirname(file), { recursive: true })
    const total = (Math.max(0, elapsedMs) / 1000).toFixed(1)
    const wait = (Math.max(0, waitMs) / 1000).toFixed(1)
    const upstream = (Math.max(0, elapsedMs - waitMs) / 1000).toFixed(1)
    appendFileSync(file, `${retries} ${total}s q${wait}s u${upstream}s\n`)
  } catch {
    // 日志失败不影响请求
  }
}
