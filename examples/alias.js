// Two public model IDs backed by the same upstream model.
const upstream = {
  model: "chat-model",
  baseURL: "https://api.example.com/v1",
  apiKey: "env:MODEL_API_KEY",
}

export default {
  models: [
    {
      id: "ds-chat",
      name: "Chat Model",
      ...upstream,
      limit: { context: 128_000, output: 8_192 },
    },
    {
      id: "ds-chat-precise",
      name: "Chat Model (precise)",
      ...upstream,
      body: { temperature: 0.1 },
      limit: { context: 128_000, output: 8_192 },
    },
  ],
}
