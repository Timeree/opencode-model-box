import { readdir } from "node:fs/promises"
import path from "node:path"
import { configHome, readConfigFile } from "./config.ts"
import { describe, log } from "./log.ts"
import type { BoxConfig, ModelSpec } from "./types.ts"

const EXTENSIONS = new Set([".ts", ".js", ".mjs", ".json"])

export function dirPath(env: Record<string, string | undefined> = process.env): string {
  return path.join(configHome(env), "opencode", "model-box")
}

function stamp(config: BoxConfig, file: string): BoxConfig {
  const models = (config.models ?? []).map((spec: ModelSpec) =>
    spec && typeof spec === "object" ? { ...spec, source: file } : spec,
  )
  return { ...config, models }
}

export interface DiscoverOptions {
  /** Throw on the first unreadable/invalid file instead of warning and skipping it. */
  strict?: boolean
}

export async function discover(dir: string = dirPath(), options: DiscoverOptions = {}): Promise<BoxConfig[]> {
  let names: string[]
  try {
    names = await readdir(dir)
  } catch (error) {
    if ((error as { code?: string }).code === "ENOENT") return []
    throw new Error(`model-box: cannot read config directory ${dir}: ${describe(error)}`)
  }

  const files = names
    .filter((name) => !name.startsWith("_") && !name.startsWith(".") && name !== "package.json")
    .filter((name) => EXTENSIONS.has(path.extname(name).toLowerCase()))
    .sort()

  const configs: BoxConfig[] = []

  for (const name of files) {
    const file = path.join(dir, name)
    try {
      const value = await readConfigFile(file)
      if (value === undefined) continue
      for (const config of Array.isArray(value) ? value : [value]) {
        configs.push(stamp(config, file))
      }
    } catch (error) {
      if (options.strict === true) throw error
      log(`skipping ${file}: ${describe(error)}`)
    }
  }

  return configs
}

function lastDefined<T>(configs: BoxConfig[], pick: (config: BoxConfig) => T | undefined): T | undefined {
  for (let index = configs.length - 1; index >= 0; index -= 1) {
    const value = pick(configs[index])
    if (value !== undefined) return value
  }
  return undefined
}

export function merge(configs: BoxConfig[]): BoxConfig {
  const models: ModelSpec[] = []
  const seen = new Map<string, number>()

  for (const config of configs) {
    for (const spec of config.models ?? []) {
      const id = spec && typeof spec === "object" ? spec.id : undefined
      if (typeof id !== "string") {
        models.push(spec)
        continue
      }

      const index = seen.get(id)
      if (index !== undefined) {
        log(`duplicate model id "${id}"${spec.source ? ` from ${spec.source}` : ""}; later wins`)
        models[index] = spec
        continue
      }

      seen.set(id, models.length)
      models.push(spec)
    }
  }

  const provider = configs.reduce<NonNullable<BoxConfig["provider"]>>(
    (result, config) => (config.provider ? { ...result, ...config.provider } : result),
    {},
  )

  const pools = configs.reduce<NonNullable<BoxConfig["pools"]>>(
    (result, config) => (config.pools ? { ...result, ...config.pools } : result),
    {},
  )

  const merged: BoxConfig = { models }
  if (Object.keys(provider).length > 0) merged.provider = provider
  if (Object.keys(pools).length > 0) merged.pools = pools

  const retry = lastDefined(configs, (config) => config.retry)
  if (retry !== undefined) merged.retry = retry

  const stateFile = lastDefined(configs, (config) => config.stateFile)
  if (stateFile !== undefined) merged.stateFile = stateFile

  return merged
}

/**
 * Splits discovered configs by their provider id so one plugin instance can register several
 * providers. Missing ids fall back to the default `model-box`, and order is preserved.
 */
export function groupByProvider(configs: BoxConfig[]): Map<string, BoxConfig[]> {
  const groups = new Map<string, BoxConfig[]>()
  for (const config of configs) {
    const raw = config.provider
    const id =
      raw !== undefined && typeof raw === "object" && typeof raw.id === "string" && raw.id.length > 0
        ? raw.id
        : "model-box"
    const list = groups.get(id)
    if (list === undefined) groups.set(id, [config])
    else list.push(config)
  }
  return groups
}
