import type { ProviderEditor } from "@opencode/plugin/promise/provider"
import { log } from "../core/log.ts"
import type { NormalizedConfig, ResolvedModel } from "../core/types.ts"

type Added = Parameters<ProviderEditor["add"]>[0]
export type ProviderInfo = Added["info"]
export type ModelInfo = Added["models"][number]

export const DEFAULT_PACKAGE = "@opencode/ai/providers/openai-compatible"
/**
 * OpenCode resolves provider credentials before the http.request hook can inject a pooled key and
 * otherwise fails intermittently with "Authorization Not Found". A placeholder satisfies that
 * lookup; the hook overwrites the header with the real key on every request.
 */
const PLACEHOLDER_KEY = "model-box"
const DEFAULT_CAPABILITIES = { input: ["text"], output: ["text"] } as const

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value)
}

function finite(value: unknown, fallback: number): number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : fallback
}

function strings(value: unknown): string[] | undefined {
  if (!Array.isArray(value)) return undefined
  const list = value.filter((entry): entry is string => typeof entry === "string" && entry.length > 0)
  return list.length > 0 ? list : undefined
}

/**
 * `@ai-sdk/*` packages need the `aisdk:` bridge; a bare scoped name would be loaded through the
 * native route and fail looking for a `model(modelID, settings)` export. Bundled `@opencode/ai/*`
 * packages pass through unchanged.
 */
export function runtimePackage(pkg: string): string {
  if (pkg.startsWith("aisdk:")) return pkg
  if (pkg.startsWith("@ai-sdk/") || pkg === "ai-gateway-provider" || pkg === "@openrouter/ai-sdk-provider") {
    return `aisdk:${pkg}`
  }
  return pkg
}

/** Deterministic provider base: the first model baseURL in model order. */
export function providerBaseURL(config: NormalizedConfig): string | undefined {
  for (const model of config.models.values()) {
    if (model.spec.baseURL !== undefined) return model.spec.baseURL
  }
  return undefined
}

export function buildProviderInfo(config: NormalizedConfig): ProviderInfo {
  const { provider } = config
  const info: Record<string, unknown> = {
    id: provider.id,
    name: provider.name === provider.id && provider.id === "model-box" ? "ModelBox" : provider.name,
    activation: provider.activation === "disabled" ? "disabled" : "enabled",
    package: runtimePackage(provider.package ?? DEFAULT_PACKAGE),
  }

  // Route init needs a baseURL before session hooks run; other models are URL-rewritten per request.
  const baseURL = providerBaseURL(config)
  // Image requests do not go through the session hooks, so they need a real credential here.
  const imageKey = [...config.models.values()].find((model) => model.spec.type === "image")?.keys[0]
  const settings: Record<string, unknown> = { apiKey: imageKey ?? PLACEHOLDER_KEY }
  if (baseURL !== undefined) settings.baseURL = baseURL
  info.settings = settings

  return info as unknown as ProviderInfo
}

export interface CostTier {
  input: number
  output: number
  cache: { read: number; write: number }
  tier?: { type: "context"; size: number }
}

export function buildCost(raw: unknown, modelID: string): CostTier[] {
  if (raw === undefined) return []
  const list = Array.isArray(raw) ? raw : [raw]
  const result: CostTier[] = []

  for (const entry of list) {
    if (!isRecord(entry)) {
      log(`model "${modelID}" cost entry must be an object; dropped`)
      continue
    }
    const cache = isRecord(entry.cache) ? entry.cache : {}
    const tier =
      isRecord(entry.tier) && entry.tier.type === "context" && Number.isFinite(entry.tier.size)
        ? { type: "context" as const, size: Math.trunc(entry.tier.size as number) }
        : undefined
    const cost: CostTier = {
      input: finite(entry.input, 0),
      output: finite(entry.output, 0),
      cache: { read: finite(cache.read, 0), write: finite(cache.write, 0) },
    }
    if (tier !== undefined) cost.tier = tier
    result.push(cost)
  }

  return result
}

export interface VariantInfo {
  id: string
  headers?: Record<string, string>
  body?: Record<string, unknown>
  settings?: Record<string, unknown>
}

export function buildVariants(raw: unknown, modelID: string): VariantInfo[] {
  if (raw === undefined) return []
  if (!Array.isArray(raw)) {
    log(`model "${modelID}" variants must be an array; ignored`)
    return []
  }

  const result: VariantInfo[] = []
  const seen = new Set<string>()

  for (const entry of raw) {
    if (!isRecord(entry) || typeof entry.id !== "string" || entry.id.length === 0) {
      log(`model "${modelID}" variant needs a non-empty string id; dropped`)
      continue
    }
    if (seen.has(entry.id)) {
      log(`model "${modelID}" duplicate variant "${entry.id}"; later wins`)
      result.splice(
        result.findIndex((variant) => variant.id === entry.id),
        1,
      )
    }
    seen.add(entry.id)
    const variant: VariantInfo = { id: entry.id }
    if (isRecord(entry.headers)) {
      variant.headers = Object.fromEntries(
        Object.entries(entry.headers).filter((pair): pair is [string, string] => typeof pair[1] === "string"),
      )
    }
    if (isRecord(entry.body)) variant.body = entry.body
    if (isRecord(entry.settings)) variant.settings = entry.settings
    result.push(variant)
  }

  return result
}

/**
 * Turns the v2 `capabilities.reasoning` shape into variants. OpenCode builds these itself for
 * models from opencode.json, but plugin-added models only get the ones we spell out, so map the
 * effort levels to the openai-compatible `reasoningEffort` setting here.
 */
function reasoningVariants(raw: unknown): VariantInfo[] {
  if (!isRecord(raw) || raw.supported !== true) return []
  const result: VariantInfo[] = []
  if (raw.toggle === true) result.push({ id: "none", settings: { reasoningEffort: "none" } })
  if (Array.isArray(raw.effort)) {
    for (const level of raw.effort) {
      if (typeof level !== "string" || level.length === 0 || level === "default") continue
      if (result.some((variant) => variant.id === level)) continue
      result.push({ id: level, settings: { reasoningEffort: level } })
    }
  }
  return result
}

export function buildCompatibility(raw: unknown, modelID: string): Record<string, unknown> | undefined {
  if (raw === undefined) return undefined
  if (!isRecord(raw)) {
    log(`model "${modelID}" compatibility must be an object; ignored`)
    return undefined
  }
  return raw
}

export function buildModelInfo(model: ResolvedModel, providerID = ""): ModelInfo {
  const spec = model.spec
  const cap = isRecord(spec.capability) ? spec.capability : {}
  const limitInput =
    spec.limit !== undefined && typeof spec.limit.input === "number" && spec.limit.input > 0
      ? Math.trunc(spec.limit.input)
      : undefined

  const image = spec.type === "image"
  const capabilities: Record<string, unknown> = {
    tools: typeof cap.tools === "boolean" ? cap.tools : !image,
    input: strings(cap.input) ?? [...DEFAULT_CAPABILITIES.input],
    output: strings(cap.output) ?? [...(image ? ["image"] : DEFAULT_CAPABILITIES.output)],
  }
  if (typeof cap.temperature === "boolean") capabilities.temperature = cap.temperature
  if (cap.reasoning !== undefined) capabilities.reasoning = cap.reasoning

  const variants = reasoningVariants(cap.reasoning)
  for (const variant of buildVariants(spec.variants, spec.id)) {
    const index = variants.findIndex((entry) => entry.id === variant.id)
    if (index >= 0) variants[index] = variant
    else variants.push(variant)
  }

  const info: Record<string, unknown> = {
    id: spec.id,
    modelID: spec.model ?? spec.id,
    providerID,
    name: spec.name ?? spec.id,
    capabilities,
    variants,
    time: { released: 0 },
    cost: buildCost(spec.cost, spec.id),
    status: spec.status ?? "active",
    enabled: spec.enabled !== false,
    limit: {
      context: Math.trunc(model.limit.context),
      output: Math.trunc(model.limit.output),
      ...(limitInput === undefined ? {} : { input: limitInput }),
    },
  }

  if (spec.type !== undefined) info.type = spec.type
  if (spec.package !== undefined) info.package = runtimePackage(spec.package)
  if (spec.headers !== undefined) info.headers = spec.headers
  if (spec.body !== undefined) info.body = spec.body
  const compatibility = buildCompatibility(spec.compatibility, spec.id)
  if (compatibility !== undefined) info.compatibility = compatibility

  return info as unknown as ModelInfo
}

export function buildModels(config: NormalizedConfig): ModelInfo[] {
  return [...config.models.values()].map((model) => buildModelInfo(model, config.provider.id))
}
