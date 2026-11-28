# 设计

```text
model-box/*.{js,mjs,ts,json}
  → discover   按文件名排序加载；损坏文件告警跳过
  → merge      模型按 id 拼接，重复 id 后到覆盖；provider/pools 浅合并
  → normalize  解析 keys/apiKey、pool、limit 与 provider 默认值，归一化 cost/variants/compatibility
  → provider.transform  注入 provider 与模型（对外 id ≠ 上游 model）
  → session hooks       http.request 换 key / http.response 记录 / retry 决策
```

状态只保存 key 隔离表：`model-box-state.json` 的 `isolated[pool] = string[]`，`pool` 为池名，模型自带 key 时为 `model:<id>`。冷却与轮换游标是进程内状态，重启归零；隔离是持久状态，删条目或删文件即恢复。
