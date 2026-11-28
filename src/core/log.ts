export const TAG = "model-box"

export function log(message: string): void {
  console.warn(`[${TAG}] ${message}`)
}

export function describe(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}
