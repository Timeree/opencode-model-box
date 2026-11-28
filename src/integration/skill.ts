import { readFileSync } from "node:fs"
import path from "node:path"
import { fileURLToPath } from "node:url"
import type { SkillEditor } from "@opencode/plugin/promise/skill"
import type { Registration } from "@opencode/plugin/promise/registration"
import { configHome } from "../core/config.ts"
import { log } from "../core/log.ts"

type SkillInfo = Parameters<SkillEditor["add"]>[0]

export const SKILL_ID = "model-box-config"
export const SKILL_DESCRIPTION = "写/改 ~/.config/opencode/model-box 下的模型配置脚本"

export interface LoadedSkill {
  info: SkillInfo
  path: string
  found: boolean
}

const FALLBACK_CONTENT = `# model-box-config

模型配置目录：\`\$XDG_CONFIG_HOME\` 或 \`~/.config\` 下的 \`opencode/model-box/\`。
放入 \`.js\`、\`.mjs\`、\`.ts\`、\`.json\`，\`export default { models: [...] }\`；以 \`_\` 或 \`.\` 开头的文件跳过。

\`\`\`js
export default {
  provider: { id: "model-box", name: "ModelBox" },
  models: [{
    id: "ds",
    model: "chat-model",
    baseURL: "https://api.example.com/v1",
    apiKey: "env:MODEL_API_KEY",
    limit: { context: 128000, output: 8192 },
  }],
}
\`\`\`

\`id\` 是 OpenCode 里选择的模型，\`model\` 是上游模型名。key 支持字符串、数组、\`env:VAR\`、\`\${VAR}\` 与函数。
`

const cache = new Map<string, SkillInfo>()

function here(): string {
  return import.meta.dirname ?? path.dirname(fileURLToPath(import.meta.url))
}

export function skillPaths(): string[] {
  const dir = here()
  const candidates = [
    path.resolve(dir, "../../docs/skill.md"),
    path.resolve(dir, "../docs/skill.md"),
    path.resolve(dir, "../../../docs/skill.md"),
    path.resolve(process.cwd(), "docs/skill.md"),
  ]
  return [...new Set(candidates)]
}

function fallbackPath(): string {
  return path.join(configHome(), "opencode", "model-box", "SKILL.md")
}

export function loadSkill(candidates: string[] = skillPaths()): LoadedSkill {
  for (const file of candidates) {
    const cached = cache.get(file)
    if (cached !== undefined) return { info: cached, path: file, found: true }

    let content: string
    try {
      content = readFileSync(file, "utf8")
    } catch {
      continue
    }
    const info = {
      id: SKILL_ID,
      name: SKILL_ID,
      description: SKILL_DESCRIPTION,
      autoinvoke: true,
      path: path.resolve(file),
      content,
    } as unknown as SkillInfo
    cache.set(file, info)
    return { info, path: path.resolve(file), found: true }
  }

  const file = fallbackPath()
  log(`skill ${SKILL_ID}: docs/skill.md not found, using inline fallback`)
  return {
    info: {
      id: SKILL_ID,
      name: SKILL_ID,
      description: SKILL_DESCRIPTION,
      autoinvoke: true,
      path: file,
      content: FALLBACK_CONTENT,
    } as unknown as SkillInfo,
    path: file,
    found: false,
  }
}

export async function installSkill(
  ctx: { skill: { transform: (callback: (editor: SkillEditor) => void) => Promise<Registration> } },
  loaded: LoadedSkill = loadSkill(),
): Promise<Registration> {
  return ctx.skill.transform((editor) => {
    const { info } = loaded

    if (editor.get(SKILL_ID) !== undefined) {
      editor.update(SKILL_ID, (skill) => {
        skill.name = info.name
        skill.description = info.description
        skill.autoinvoke = info.autoinvoke
        skill.path = info.path
        skill.content = info.content
      })
      return
    }

    editor.add(info)
  })
}

export function clearSkillCache(): void {
  cache.clear()
}

export function skillSummary(loaded: LoadedSkill): string {
  return `${loaded.info.id} (${loaded.found ? loaded.path : "inline fallback"})`
}
