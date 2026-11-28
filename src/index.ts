import { Plugin } from "@opencode/plugin"
import { setup } from "./integration/plugin.ts"

export { Box, setup } from "./integration/plugin.ts"
export type { SetupOptions } from "./integration/plugin.ts"
export { buildModelInfo, buildModels, buildProviderInfo, providerBaseURL } from "./integration/model.ts"
export { Gate, QueueFullError, QUEUE } from "./core/gate.ts"
export type { GateOptions, GateView } from "./core/gate.ts"
export {
  keyForAttempt,
  onRetryDecision,
  retryAfterMs,
  roundExpired,
  roundKey,
} from "./integration/retry.ts"
export type { DecisionResult, DecisionState, Round } from "./integration/retry.ts"

export default Plugin.define({
  id: "opencode-model-box",
  setup,
})
