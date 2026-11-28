// Per-model request rewriting. Copy into the model-box config directory.
export default {
  models: [
    {
      id: "chat-model",
      name: "Chat Model",
      model: "chat-model",
      baseURL: "https://api.example.com/v1",
      apiKey: "env:MODEL_API_KEY",
      limit: { context: 128_000, output: 8_192 },
      request(input) {
        input.headers.set("x-box", "1")

        if (input.body && typeof input.body === "object") {
          input.body.temperature = 0.2
        }

        // Returning a Request replaces the outgoing request as-is.
        if (input.headers.get("x-box-beta") === "1") {
          const url = new URL(input.request.url)
          url.pathname = url.pathname.replace("/v1/", "/beta/")
          const body =
            input.body === undefined
              ? undefined
              : typeof input.body === "string"
                ? input.body
                : JSON.stringify(input.body)
          return new Request(url, {
            method: input.request.method,
            headers: input.headers,
            body,
          })
        }
      },
    },
  ],
}
