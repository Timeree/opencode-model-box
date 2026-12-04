# opencode-model-box

OpenCode V2 插件：用脚本维护自己的模型盒子——自定义对外模型、key 池、请求改写与重试策略。

- 配置目录丢脚本即生效，支持热加载
- 对外模型 ID 与上游模型可不同；`limit`/`cost`/`capability`/`variants`/`compatibility` 等标准参数齐全
- 每模型 key 池：轮换、401/403 隔离（持久化）、429 冷却；冷却期间请求会等待可用 key，不会无凭据发送
- 重试完全由插件负责（按阶梯重发请求），不受 OpenCode 原生 ~11 次上限约束
- 每模型有序或随机队列：上限、429 暂停、放行间隔
- `request` 脚本可改 headers/body 或替换 `Request`
- skill `model-box-config` 随仓库提供（`.opencode/skills/`），仅本项目中可用，AI 可自行编写配置

## 安装

```jsonc
// ~/.config/opencode/opencode.json
{
  "plugins": ["/abs/path/to/opencode-model-box"]
}
```

插件在启动时读取配置目录；之后目录内文件变化会自动热加载（300ms 防抖，坏文件只告警）。

## 配置目录

`${XDG_CONFIG_HOME:-~/.config}/opencode/model-box/`

- 文件：`*.mjs` `*.js` `*.ts` `*.json`，`export default BoxConfig | BoxConfig[]`
- `_` 或 `.` 开头、`package.json` 跳过；按文件名排序合并，同 `id` 模型后到覆盖

## 脚本

```js
export default {
  provider: { id: "model-box", name: "ModelBox" },
  models: [{
    id: "Chat-Model",                 // 对外 ID
    model: "chat-model",            // 上游 ID，默认同 id
    baseURL: "https://api.example.com/v1",
    keys: ["env:MODEL_API_KEY"],    // 或 apiKey / pool
    limit: { context: 128_000, output: 8_192 },
    capability: { tools: true, input: ["text"] },
    queue: { limit: 20, pauseMs: 5_000, intervalMs: 500 },
    retry: (ctx) => ({ retry: ctx.attempt < 5, rotate: true }),
  }],
}
```

### BoxConfig

| 字段 | 说明 |
|---|---|
| `provider` | `{ id, name, package, activation }`，默认 `model-box / ModelBox / @opencode/ai/providers/openai-compatible / enabled`；每个配置文件按自己的 provider.id 注册为独立供应商 |
| `models` | 必填，模型数组 |
| `pools` | 命名 key 池 `{ name: { keys } }` |
| `retry` | 全局重试配置，见下 |
| `queue` | 全局队列默认值 |
| `stateFile` | 隔离状态文件，默认 `~/.config/opencode/model-box-state.json` |

### ModelSpec

| 字段 | 说明 |
|---|---|
| `id` / `name` / `model` | 对外 ID / 显示名 / 上游 ID |
| `type` | 模型类型，默认 `chat`；图片生成用 `image`，并给模型加 `package: "@opencode/ai/providers/openai-compatible/images"` |
| `baseURL` | 上游地址；同一 provider 内可按模型改写 URL，不同上游建议拆到不同配置文件/供应商 |
| `keys` / `apiKey` / `pool` | key 来源，数组、`env:VAR`、`${VAR}`、函数均可，自动去重 |
| `headers` / `body` | 附加头与请求体字段 |
| `limit` | `{ context, input?, output }`；未填时启动会请求 `/models` 自动补齐 |
| `cost` | `[{ input, output, cache:{read,write}, tier? }]`（美元/百万 token）或单个对象 |
| `capability` | `{ tools, input, output, temperature, reasoning }`；`reasoning: { supported: true, toggle?: true, effort?: ["low","medium","high"] }` 会生成对应思考强度变体（选择时用 `#low` 等） |
| `variants` / `compatibility` / `status` / `package` / `enabled` | 透传到模型列表 |
| `queue` | `{ enabled, limit, pauseMs, intervalMs, order, concurrency }`，默认 `true / 100 / 5000 / 500 / fifo / 1`；`enabled: false` 表示该模型不入队、每个请求独立处理；响应头（返回码）到达即出队，重试与流式输出都不占槽位 |
| `retry` | 该模型的重试配置对象或脚本；对象与全局浅合并（`ladder` 等可逐模型覆盖） |

### retry

```js
retry: {
  maxAttempts: 12, baseMs: 1000, factor: 1.6, capMs: 120_000, retryAfter: true,
  ladder: [{ times: 10, baseMs: 500 }, { times: 10, baseMs: 500, stepMs: 500 }],
  script: (ctx) => ({ retry: true, delay: 500, rotate: true, isolate: false, coolMs: 500 }),
}
```

- `ladder` 只作用于 429，逐档次数与延时；用尽即失败，优先于 `maxAttempts`
- `retryAfter: false` 忽略服务端 `Retry-After`
- 脚本入参：`{ sessionID, providerID, modelID, attempt, failures, status?, type?, message?, retryAfterMs?, key?, keyIndex?, pool[] }`
- 默认策略：`400/404/422` 放弃；`401/403` 隔离并换 key；`429/5xx` 退避换 key；传输错误原 key 重试

### request

```js
request(ctx) {
  ctx.headers.set("x-tenant", "acme")
  ctx.body.temperature = 0.2
  // 返回 Request 可整包替换；返回 Response 无效（无法短路，仅告警）
}
```

`ctx`: `{ request, headers, body, key, attempt, providerID, modelID, upstreamID, kind, pool, state }`

## 机制

1. 启动时扫描配置目录 → 注入 provider/model
2. `http.request`：队列放行 → URL 改写 → 写入 key → 执行 `request` 脚本
3. `http.response`：可重试响应按阶梯自行重发（换 key、429 暂停队列），成功则替换响应
4. 阶梯用尽时把 429/5xx 改写为 422（`model-box: retries exhausted ...`），避免 OpenCode 再走自己的重试
5. 队列串行：按顺序逐个放行，响应头到达即视为请求结束；429 时整条队列暂停 `pauseMs`
6. 每次调用把 `重试次数 总耗时` 追加到 `~/.local/state/opencode/model-box/<月份>/<模型ID>.log`（耗时从入队到响应成功，0.1s 精度）；`MODEL_BOX_LOG=off` 关闭，`MODEL_BOX_LOG=<dir>` 改目录
7. 配置变更热加载，重建模型/key 池/队列/重试

## 排错

- **模型没出现**：看日志 `[model-box]`；配置文件名/默认导出是否正确
- **一直 429**：`attempt`/`delay` 日志在 `[model-box]`；检查 key 与阶梯
- **看不到列表更新**：模型列表由 server 持有，必要时重启 OpenCode
