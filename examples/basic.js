// Copy into ${XDG_CONFIG_HOME:-~/.config}/opencode/model-box/basic.js
export default {
  provider: { id: "model-box", name: "ModelBox" },
  models: [
    {
      id: "chat-model",
      name: "Chat Model",
      model: "chat-model",
      baseURL: "https://api.example.com/v1",
      apiKey: "env:MODEL_API_KEY",
      limit: { context: 128_000, output: 8_192 },
    },
  ],
}
