// Multi-key pool + custom retry policy. Copy into the model-box config directory.
const MAX_ATTEMPTS = 8
const BASE_MS = 1_000
const FACTOR = 1.6
const CAP_MS = 120_000

const wait = (failures) =>
  Math.min(CAP_MS, Math.round(BASE_MS * FACTOR ** Math.max(0, failures - 1)))

export default {
  pools: {
    shared: {
      keys: ["env:MODEL_KEY_1", "env:MODEL_KEY_2", "env:MODEL_KEY_3"],
    },
  },
  retry: {
    maxAttempts: MAX_ATTEMPTS,
    script: ({ status, type, attempt, failures, retryAfterMs, pool }) => {
      if (status === 401 || status === 403) {
        return {
          retry: pool.some((entry) => !entry.isolated),
          delay: 0,
          rotate: true,
          isolate: true,
        }
      }

      if (status === 429) {
        const delay = retryAfterMs ?? wait(failures)
        return { retry: attempt < MAX_ATTEMPTS, delay, rotate: true, coolMs: delay }
      }

      if (status !== undefined && status >= 500) {
        const delay = wait(failures)
        return { retry: attempt < MAX_ATTEMPTS, delay, rotate: true, coolMs: delay }
      }

      if (type === "provider.transport" || type === "provider.timeout") {
        return { retry: attempt < MAX_ATTEMPTS, delay: 0 }
      }

      return { retry: attempt < MAX_ATTEMPTS, delay: wait(failures), rotate: true }
    },
  },
  models: [
    {
      id: "chat-model",
      name: "Chat Model",
      model: "chat-model",
      baseURL: "https://api.example.com/v1",
      pool: "shared",
      limit: { context: 128_000, output: 8_192 },
    },
  ],
}
