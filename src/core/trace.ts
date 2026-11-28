import { appendFileSync, mkdirSync } from "node:fs"
import { homedir } from "node:os"
import path from "node:path"

/** `MODEL_BOX_LOG=off` disables; any other value is the log path. */
export function tracePath(env: Record<string, string | undefined> = process.env): string | undefined {
  const value = env.MODEL_BOX_LOG?.trim()
  if (value === "off") return undefined
  if (value) return value
  const state = env.XDG_STATE_HOME?.trim() || path.join(homedir(), ".local", "state")
  return path.join(state, "opencode", "model-box.log")
}

export function trace(line: string, env: Record<string, string | undefined> = process.env): void {
  const file = tracePath(env)
  if (file === undefined) return
  try {
    mkdirSync(path.dirname(file), { recursive: true })
    appendFileSync(file, `${new Date().toISOString()} ${line}\n`)
  } catch {
    // 日志失败不影响请求
  }
}
