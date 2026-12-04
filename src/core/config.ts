import { access, copyFile, readFile, rm } from "node:fs/promises"
import { homedir } from "node:os"
import path from "node:path"
import { pathToFileURL } from "node:url"
import { QUEUE } from "./gate.ts"
import { describe, log } from "./log.ts"
import type {
  BoxConfig,
  KeySource,
  LadderTier,
  ModelSpec,
  NormalizedConfig,
  PoolSpec,
  ProviderDefaults,
  QueueOptions,
  QueueSpec,
  ResolvedModel,
  RetryConfig,
} from "./types.ts"

const EXTENSIONS = ["ts", "js", "mjs", "json"] as const
const ACTIVATION = new Set(["auto", "enabled", "disabled"])
const LIMIT = { context: 128_000, output: 8_192 } as const

export type ConfigFile = BoxConfig | BoxConfig[]

export function defineConfig(config: BoxConfig): BoxConfig {
  return config
}

export function configHome(env: Record<string, string | undefined> = process.env): string {
  const base = env.XDG_CONFIG_HOME?.trim()
  return base ? base : path.join(homedir(), ".config")
}

export async function resolveKeys(
  source: KeySource | undefined,
  env: Record<string, string | undefined> = process.env,
): Promise<string[]> {
  const keys: string[] = []
  const seen = new Set<string>()

  const add = (value: string): void => {
    const key = value.trim()
    if (!key || seen.has(key)) return
    seen.add(key)
    keys.push(key)
  }

  const visit = async (value: unknown): Promise<void> => {
    if (typeof value === "function") {
      await visit(await (value as () => KeySource | Promise<KeySource>)())
      return
    }
    if (Array.isArray(value)) {
      for (const entry of value) await visit(entry)
      return
    }
    if (typeof value !== "string") return

    const raw = value.trim()
    if (raw.startsWith("env:")) {
      const name = raw.slice(4).trim()
      if (name) add(env[name] ?? "")
      return
    }
    if (raw.includes("${")) {
      add(raw.replace(/\$\{([^}]+)\}/g, (_, name: string) => env[name.trim()] ?? ""))
      return
    }
    add(raw)
  }

  await visit(source)
  return keys
}

export function mask(key: string): string {
  const value = key.trim()
  if (value.length <= 8) return "***"
  return `${value.slice(0, 4)}…${value.slice(-4)}`
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value)
}

function isConfig(value: unknown): value is BoxConfig {
  return isRecord(value) && Array.isArray(value.models)
}

function text(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() ? value.trim() : undefined
}

function unwrap(value: unknown): unknown {
  while (isRecord(value) && !isConfig(value) && "default" in value) value = value.default
  return value
}

async function exists(file: string): Promise<boolean> {
  try {
    await access(file)
    return true
  } catch {
    return false
  }
}

let moduleLoads = 0

async function importModule(url: string): Promise<unknown> {
  const module = await import(url)
  return module.default ?? module
}

/**
 * Loads one script through an ephemeral copy in the same directory. Bun keys its module cache by
 * resolved path and ignores the query string, so re-importing an edited file in place keeps
 * returning the first evaluation; a fresh file name sidesteps that. The copy is dot-prefixed so
 * discovery and the watcher skip it, and it stays beside the original so relative imports resolve.
 */
async function loadScript(file: string): Promise<unknown> {
  const resolved = path.resolve(file)
  const load = ++moduleLoads
  const temp = path.join(path.dirname(resolved), `.model-box-load-${process.pid}-${load}${path.extname(resolved)}`)
  try {
    await copyFile(resolved, temp)
  } catch {
    // Directory not writable: fall back to importing in place (query only busts caches that honor it).
    return importModule(`${pathToFileURL(resolved).href}?load=${load}`)
  }
  try {
    return await importModule(`${pathToFileURL(temp).href}?load=${load}`)
  } finally {
    await rm(temp, { force: true }).catch(() => {})
  }
}

export async function readConfigFile(file: string): Promise<ConfigFile | undefined> {
  let raw: unknown

  if (file.toLowerCase().endsWith(".json")) {
    let source: string
    try {
      source = await readFile(file, "utf8")
    } catch (error) {
      if ((error as { code?: string }).code === "ENOENT") return undefined
      throw new Error(`model-box: cannot read ${file}: ${describe(error)}`)
    }
    try {
      raw = JSON.parse(source.replace(/^\uFEFF/, ""))
    } catch (error) {
      throw new Error(`model-box: invalid JSON in ${file}: ${describe(error)}`)
    }
  } else {
    try {
      raw = await loadScript(file)
    } catch (error) {
      throw new Error(`model-box: cannot load ${file}: ${describe(error)}`)
    }
  }

  const value = unwrap(raw)
  const entries = Array.isArray(value) ? value : [value]
  for (const entry of entries) {
    if (!isConfig(entry)) {
      throw new Error(`model-box: ${file} must export a BoxConfig or BoxConfig[]`)
    }
  }
  return value as ConfigFile
}

export async function loadConfig(
  file?: string,
  env: Record<string, string | undefined> = process.env,
): Promise<BoxConfig | undefined> {
  const explicit = (file ?? env.MODEL_BOX_CONFIG)?.trim()
  const candidates = explicit
    ? [explicit]
    : EXTENSIONS.map((ext) => path.join(configHome(env), "opencode", `model-box.${ext}`))

  for (const candidate of candidates) {
    if (!(await exists(candidate))) continue
    const value = await readConfigFile(candidate)
    if (value === undefined) continue
    if (Array.isArray(value)) {
      throw new Error(`model-box: ${candidate} must export a single config; use the config directory`)
    }
    return value
  }

  return undefined
}

const QUEUE_FIELDS = ["limit", "pauseMs", "intervalMs", "concurrency"] as const

function queueInt(value: unknown, field: string, where: string): number | undefined {
  if (value === undefined) return undefined
  const min = field === "limit" || field === "concurrency" ? 1 : 0
  if (typeof value === "number" && Number.isInteger(value) && value >= min) return value
  const rule = min === 1 ? "a positive integer" : "a non-negative integer"
  log(`${where}queue.${field} must be ${rule}; ignored`)
  return undefined
}

function queueOf(raw: unknown, modelID?: string): QueueSpec {
  const where = modelID === undefined ? "" : `model "${modelID}" `
  if (raw === undefined) return {}
  if (!isRecord(raw)) {
    log(`${where}queue must be an object; ignored`)
    return {}
  }

  const spec: QueueSpec = {}
  for (const field of QUEUE_FIELDS) {
    const value = queueInt(raw[field], field, where)
    if (value !== undefined) spec[field] = value
  }

  if (raw.enabled !== undefined) {
    if (typeof raw.enabled === "boolean") spec.enabled = raw.enabled
    else log(`${where}queue.enabled must be a boolean; ignored`)
  }

  if (raw.order !== undefined) {
    if (raw.order === "fifo" || raw.order === "random") spec.order = raw.order
    else log(`${where}queue.order must be "fifo" or "random"; ignored`)
  }
  return spec
}

function intAtLeast(value: unknown, min: number): number | undefined {
  return typeof value === "number" && Number.isInteger(value) && value >= min ? value : undefined
}

function ladderOf(raw: unknown): LadderTier[] | undefined {
  if (raw === undefined) return undefined
  if (!Array.isArray(raw)) {
    log(`retry.ladder must be an array; ignored`)
    return undefined
  }

  const tiers: LadderTier[] = []
  raw.forEach((entry, index) => {
    const times = isRecord(entry) ? intAtLeast(entry.times, 1) : undefined
    const baseMs = isRecord(entry) ? intAtLeast(entry.baseMs, 0) : undefined
    const stepMs = isRecord(entry) && entry.stepMs !== undefined ? intAtLeast(entry.stepMs, 0) : undefined
    const capMs = isRecord(entry) && entry.capMs !== undefined ? intAtLeast(entry.capMs, 0) : undefined
    const stepOk =
      (!isRecord(entry) || entry.stepMs === undefined || stepMs !== undefined) &&
      (!isRecord(entry) || entry.capMs === undefined || capMs !== undefined)

    if (times === undefined || baseMs === undefined || !stepOk) {
      log(`retry.ladder[${index}] needs positive integer times and non-negative integer baseMs/stepMs; dropped`)
      return
    }

    const tier: LadderTier = { times, baseMs }
    if (stepMs !== undefined) tier.stepMs = stepMs
    if (capMs !== undefined) tier.capMs = capMs
    tiers.push(tier)
  })

  return tiers.length > 0 ? tiers : undefined
}

export function retryOf(raw: unknown): RetryConfig {
  if (raw === undefined) return {}
  if (!isRecord(raw)) {
    log("retry must be an object; ignored")
    return {}
  }
  const retry: RetryConfig = { ...(raw as RetryConfig) }
  const ladder = ladderOf(retry.ladder)
  if (ladder === undefined) delete retry.ladder
  else retry.ladder = ladder
  return retry
}

function limitOf(spec: Record<string, unknown>, field: "context" | "output"): number | undefined {
  const limit = spec.limit
  if (limit === undefined) return undefined
  if (!isRecord(limit)) throw new Error(`model-box: model "${String(spec.id)}" limit must be an object`)

  const value = limit[field]
  if (value === undefined) return undefined
  if (typeof value !== "number" || !Number.isFinite(value) || value <= 0) {
    throw new Error(`model-box: model "${String(spec.id)}" limit.${field} must be a positive number`)
  }
  return value
}

export async function normalize(
  config: BoxConfig,
  env: Record<string, string | undefined> = process.env,
): Promise<NormalizedConfig> {
  if (!isRecord(config)) throw new Error("model-box: config must be an object")
  if (!Array.isArray(config.models)) throw new Error("model-box: config.models must be an array")
  if (config.provider !== undefined && !isRecord(config.provider)) {
    throw new Error("model-box: config.provider must be an object")
  }

  const rawProvider = config.provider ?? {}
  const activation = rawProvider.activation ?? "auto"
  if (typeof activation !== "string" || !ACTIVATION.has(activation)) {
    throw new Error(`model-box: invalid provider.activation "${String(activation)}"`)
  }

  const providerID = text(rawProvider.id) ?? "model-box"
  const provider: ProviderDefaults = {
    id: providerID,
    name: text(rawProvider.name) ?? providerID,
    activation: activation as ProviderDefaults["activation"],
  }
  const pkg = text(rawProvider.package)
  if (pkg !== undefined) provider.package = pkg

  const pools = new Map<string, PoolSpec>()
  if (config.pools !== undefined) {
    if (!isRecord(config.pools)) throw new Error("model-box: config.pools must be an object")
    for (const [name, pool] of Object.entries(config.pools)) {
      if (!isRecord(pool)) throw new Error(`model-box: pool "${name}" must be an object`)
      const spec = { ...pool } as unknown as PoolSpec
      if (pool.order !== undefined) {
        if (pool.order === "fifo" || pool.order === "random") spec.order = pool.order
        else log(`model-box: pool "${name}" order must be "fifo" or "random"; ignored`)
      }
      pools.set(name, spec)
    }
  }

  const models = new Map<string, ResolvedModel>()
  const poolKeys = new Map<string, string[]>()
  const queue = { ...QUEUE, ...queueOf(config.queue) }

  const poolOf = async (name: string): Promise<string[]> => {
    const cached = poolKeys.get(name)
    if (cached !== undefined) return cached
    const keys = await resolveKeys(pools.get(name)?.keys, env)
    poolKeys.set(name, keys)
    return keys
  }

  for (const entry of config.models as unknown[]) {
    if (!isRecord(entry)) throw new Error("model-box: every model must be an object")

    const modelID = text(entry.id)
    if (modelID === undefined) throw new Error("model-box: every model needs a non-empty string id")
    if (models.has(modelID)) throw new Error(`model-box: duplicate model id "${modelID}"`)

    const spec = entry as unknown as ModelSpec
    const poolKey = text(entry.pool) ?? providerID
    const own = await resolveKeys(spec.keys ?? spec.apiKey, env)
    const keys = own.length > 0 ? own : await poolOf(poolKey)

    models.set(modelID, {
      spec: { ...spec, id: modelID, model: spec.model ?? modelID },
      keys,
      poolKey,
      keyless: keys.length === 0,
      limit: {
        context: limitOf(entry, "context") ?? LIMIT.context,
        output: limitOf(entry, "output") ?? LIMIT.output,
      },
      queue: { ...queue, ...queueOf(entry.queue, modelID) } satisfies QueueOptions,
      retry: {},
    })
  }

  const retry = retryOf(config.retry)
  for (const model of models.values()) {
    const own = model.spec.retry
    if (typeof own === "function") model.retry = { ...retry, script: own }
    else if (own !== undefined) model.retry = { ...retry, ...retryOf(own) }
    else model.retry = retry
  }

  const normalized: NormalizedConfig = {
    provider,
    models,
    pools,
    retry,
  }
  const stateFile = text(config.stateFile)
  if (stateFile !== undefined) normalized.stateFile = stateFile
  return normalized
}
