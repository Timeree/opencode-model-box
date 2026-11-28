export const AUTH_HEADER_NAMES = [
  "authorization",
  "x-api-key",
  "api-key",
  "x-goog-api-key",
  "anthropic-api-key",
  "x-stainless-api-key",
] as const

export interface Shape {
  name: string
  prefix: string
}

const SCHEME = /^[A-Za-z][A-Za-z0-9_-]*\s+/
const BEARER = /^Bearer\s+/i

function token(value: string): string {
  return value.replace(SCHEME, "").trim()
}

export function captureShapes(headers: Headers): Shape[] {
  const shapes: Shape[] = []

  for (const name of AUTH_HEADER_NAMES) {
    const value = headers.get(name)
    if (!value) continue
    shapes.push({ name, prefix: value.match(SCHEME)?.[0] ?? "" })
  }

  return shapes
}

export function readKey(headers: Headers, keys: readonly string[]): string | undefined {
  for (const name of AUTH_HEADER_NAMES) {
    const value = headers.get(name)
    if (!value) continue
    const current = token(value)
    if (keys.includes(current)) return current
  }
  return undefined
}

export function writeKey(headers: Headers, key: string, shapes: readonly Shape[]): void {
  if (shapes.length === 0) {
    headers.set("authorization", `Bearer ${key}`)
    return
  }

  for (const shape of shapes) {
    const bearer = shape.name === "authorization" && BEARER.test(shape.prefix)
    headers.set(shape.name, `${bearer ? "Bearer " : shape.prefix}${key}`)
  }
}
