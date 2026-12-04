---
name: model-box-config
description: 写/改 ~/.config/opencode/model-box 下的模型配置脚本（本仓库插件的自定义模型网关）。新增模型、改重试/队列/并发、配 key 池时使用。
---

# model-box-config
id: model-box-config
scope: model-box 配置脚本

## 目录/文件
`${XDG_CONFIG_HOME:-~/.config}/opencode/model-box/`，仅一层不递归；配置目录热加载（300ms 防抖），坏文件只告警不影响运行，无需重启。
`.mjs|.js|.ts|.json`（大小写不敏感）；`export default BoxConfig|BoxConfig[]`；`_`/`.` 前缀与 `package.json` 跳过；按文件名排序合并，同 `id` 模型后到覆盖，坏文件警告后跳过。

## 最小示例
```js
export default {
  provider: { id: "box", name: "Box" },
  models: [{
    id: "ds",
    model: "chat-model",
    baseURL: "https://api.example.com/v1",
    apiKey: "env:MODEL_API_KEY",
    limit: { context: 128_000, output: 8_192 },
    request: (ctx) => ctx.headers.set("x-tenant", "acme"),
    retry: (ctx) => ({ retry: ctx.attempt < 5, rotate: true }),
  }],
}
```

## 字段
`BoxConfig`: `provider{id,name,package,activation}`（每个配置文件按 id 注册为独立供应商） | `models[]`(必填) | `pools{name:{keys}}` | `retry{maxAttempts,baseMs,factor,capMs,retryAfter,ladder,script}` | `queue{enabled,limit,pauseMs,intervalMs,order,concurrency}` | `stateFile`(默认 `~/.config/opencode/model-box-state.json`)；调用日志写 `<state>/model-box/<月份>/<模型ID>.log`，内容为重试次数
`ModelSpec`: `id*` | `name` | `model` | `type`(chat/image/video) | `baseURL` | `keys|apiKey` | `pool` | `headers` | `body` | `limit{context,input,output}`（未填时启动请求 `/models` 自动补齐） | `queue{enabled,limit,pauseMs,intervalMs,order,concurrency}` | `cost` | `capability{tools,input,output,temperature,reasoning}` | `variants[{id,headers,body,settings}]` | `compatibility` | `enabled` | `status` | `package` | `retry` | `request`
`cost`: `{input,output,cache?{read,write},tier?{type:"context",size}}` 或其数组；数值缺省按 `0`，非对象项告警后丢弃
默认：`provider.id=model-box`、`name=id`、`activation=auto`、`package=@opencode/ai/providers/openai-compatible`；`model=id`、`pool=provider.id`、`limit=128000/8192`、`status=active`、`enabled` 默认 true
`baseURL`：provider 取模型顺序中第一个 `baseURL`；其他模型按请求前缀改写 URL（对上层仍是单 provider）

## key
`"k"` | `["k1","k2"]` | `"env:VAR"` | `"sk-${VAR}"` | `() => ...` / `async () => ...`（返回值递归解析）
trim、去重、丢空；`keys` 先于 `apiKey`；模型自身 key 为空才用 `pool`，仍空则 keyless

## retry
重试在插件内完成（自建请求重发），不受 OpenCode 原生 ~11 次上限约束；原生 retry 一律否决。
配置：`{maxAttempts=12, baseMs=1000, factor=1.6, capMs=120000, retryAfter=true, ladder, script}`；退避 `min(capMs, baseMs*factor^(failures-1))`，`delay` 截断到 `0..capMs`
`retryAfter=false` 忽略服务端 `Retry-After`，`429` 固定按退避等待
`ladder` 仅作用于 `429`：按总 attempt 逐档取 `min(capMs, baseMs + stepMs*(档内序号-1))`，用尽放弃；优先于 `maxAttempts`/退避。示例 `[{times:1,baseMs:0},{times:5,baseMs:500},{times:5,baseMs:500,stepMs:500},{times:15,baseMs:500,stepMs:500}]` = 1 次立即 + 5 次 0.5s + 5 次 0.5s×n + 15 次 0.5s×n（共 26 次）
`script(ctx)` → `{retry, delay?, rotate?, isolate?, coolMs?}`：`rotate` 换下一可用 key，`isolate` 永久隔离，`coolMs` 冷却当前 key
`ctx`: `{sessionID, providerID, modelID, attempt, failures, status?, type?, message?, retryAfterMs?, key?, keyIndex?, pool[]}`，`pool[]` 项 `{key, index, isolated, cooldownMs}`
默认策略：`400/404/422` 及 `provider.invalid-request` 放弃；`401/403` isolate+rotate；`429` 尊重 `Retry-After`(`retryAfterMs`) 否则退避+rotate+cool；`5xx` 退避+rotate+cool；transport 错误原 key 重试；其余退避
模型 `retry` 优先全局 `retry.script`；脚本异常回退默认策略；`maxAttempts` 只约束默认策略

## queue
每模型内存请求队列（默认 `{limit:100,pauseMs:5000,intervalMs:500,order:"fifo"}`，模型 `queue` 覆盖全局）：primary 请求每 `intervalMs` 放行一个，`fifo` 按到达顺序、`random` 每次随机挑一个；`429` 暂停 `pauseMs` 后继续；等待超过 `limit` 直接失败且不重试
`limit`/`pauseMs`/`intervalMs` 必须为正整数，非法值告警忽略；队列状态仅内存，重载后清空

## request
`request(ctx)` 改 `headers`/`body`；返回 `void` 重建、`Request` 替换；返回 `Response` 无效（运行时忽略并告警一次）；异常原样发送
`ctx`: `{request, headers, body, key?, attempt, providerID, modelID, upstreamID, kind, pool[], state}`
