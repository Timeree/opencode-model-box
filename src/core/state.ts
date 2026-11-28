import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs"
import path from "node:path"
import { configHome } from "./config.ts"
import { describe, log } from "./log.ts"

export interface State {
  version: 1
  isolated: Record<string, string[]>
}

const VERSION = 1

export function statePath(env: Record<string, string | undefined> = process.env): string {
  return path.join(configHome(env), "opencode", "model-box-state.json")
}

function empty(): State {
  return { version: VERSION, isolated: {} }
}

function groups(raw: unknown): Record<string, string[]> {
  const result: Record<string, string[]> = {}
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) return result

  for (const [name, value] of Object.entries(raw)) {
    if (!Array.isArray(value)) continue
    const keys = [...new Set(value.filter((entry): entry is string => typeof entry === "string" && entry.length > 0))]
    if (keys.length > 0) result[name] = keys
  }
  return result
}

export function readState(file: string = statePath()): State | undefined {
  let source: string
  try {
    source = readFileSync(file, "utf8")
  } catch (error) {
    if ((error as { code?: string }).code === "ENOENT") return empty()
    log(`cannot read state ${file}: ${describe(error)}`)
    return undefined
  }

  let raw: unknown
  try {
    raw = JSON.parse(source.replace(/^\uFEFF/, ""))
  } catch (error) {
    log(`invalid state ${file}: ${describe(error)}`)
    return undefined
  }

  if (raw === null || typeof raw !== "object" || (raw as { version?: unknown }).version !== VERSION) {
    log(`unsupported state ${file}`)
    return undefined
  }

  return { version: VERSION, isolated: groups((raw as { isolated?: unknown }).isolated) }
}

export function writeState(state: State, file: string = statePath()): void {
  let tmp: string | undefined
  try {
    mkdirSync(path.dirname(file), { recursive: true })
    // Rename in the same directory keeps the state readable if the process dies mid-write.
    tmp = `${file}.${process.pid}.tmp`
    writeFileSync(tmp, `${JSON.stringify(state, null, 2)}\n`)
    renameSync(tmp, file)
    tmp = undefined
  } catch (error) {
    log(`cannot write state ${file}: ${describe(error)}`)
  } finally {
    if (tmp !== undefined) {
      try {
        rmSync(tmp, { force: true })
      } catch {
        // Stale temp cleanup must not mask the original failure.
      }
    }
  }
}
