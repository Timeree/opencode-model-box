import { describe, log } from "./log.ts"
import type { RequestInput, RequestScript } from "./types.ts"

export interface AppliedRequest {
  request?: Request
  response?: Response
}

function trimSlash(value: string): string {
  return value.replace(/\/+$/, "")
}

/** Replaces a known base prefix, leaving other URLs untouched. */
export function rewriteBase(url: string, from: string, to: string): string {
  const source = trimSlash(from)
  const target = trimSlash(to)
  if (source === "" || source === target) return url
  if (url === source) return target

  const rest = url.slice(source.length)
  if (url.startsWith(source) && (rest.startsWith("/") || rest.startsWith("?"))) return `${target}${rest}`
  return url
}

export function rewriteRequest(request: Request, from: string, to: string): Request {
  const url = rewriteBase(request.url, from, to)
  return url === request.url ? request : new Request(url, request)
}

function bodyInit(body: unknown): BodyInit {
  if (typeof body === "string") return body
  if (
    body instanceof Blob ||
    body instanceof FormData ||
    body instanceof URLSearchParams ||
    body instanceof ArrayBuffer ||
    ArrayBuffer.isView(body)
  ) {
    return body as BodyInit
  }
  return JSON.stringify(body)
}

export function mergeBody(input: RequestInput): BodyInit | undefined {
  return input.body === undefined ? undefined : bodyInit(input.body)
}

export function buildRequest(input: RequestInput): Request {
  const body = mergeBody(input)
  const init: RequestInit = { headers: input.headers }
  if (body !== undefined) init.body = body
  return new Request(input.request, init)
}

export async function applyRequest(
  script: RequestScript | undefined,
  input: RequestInput,
): Promise<AppliedRequest> {
  if (script === undefined) return { request: input.request }

  let result: void | Request | Response
  try {
    result = await script(input)
  } catch (error) {
    log(`request script failed for ${input.providerID}/${input.modelID}, sending unchanged: ${describe(error)}`)
    return { request: input.request }
  }

  if (result instanceof Response) return { response: result }
  if (result instanceof Request) return { request: result }
  return { request: buildRequest(input) }
}
