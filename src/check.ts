import type { Plugin } from "@opencode/plugin"
import type { PermissionEvaluation } from "@opencode/plugin/promise/permission"
import { parseModel } from "./classifier"
import { mergedRules, ruleSummary } from "./rules"

export const rpc = {
  id: "opencode-auto-mode",
  methods: {
    status: { input: {}, output: { type: "object" } },
    setModel: {
      input: {
        type: "object", required: ["model"],
        properties: { model: { anyOf: [{ type: "string" }, { type: "null" }] } },
      },
      output: { type: "object" },
      errors: { locked: { type: "object" }, invalid_model: { type: "object" } },
    },
  },
  events: { checked: { schema: { type: "object" } } },
} as const

export async function selfCheck(ctx: Plugin.Context, event: PermissionEvaluation, name: unknown) {
  const warnings: string[] = []
  const model = parseModel(name)
  if (!model) warnings.push("审查模型应为 provider/model 格式的字符串")
  else {
    const models = await ctx.model.list({ types: ["chat"] })
    if (!models.data.some(item => item.providerID === model.providerID && item.id === model.id))
      warnings.push("指定的审查模型不可用")
  }

  const rules = await mergedRules(ctx, event, await ctx.session.get({ sessionID: event.sessionID }))
  if (!rules) warnings.push("无法取得代理权限规则")
  else {
    const { ask, broad, specific } = ruleSummary(rules)
    if (ask.length) warnings.push("整类询问规则，命中时无法自动审批：" + ask.join("、"))
    if (broad.length) warnings.push("宽泛规则按默认放行处理，仍可能送审：" + broad.join("、"))
    if (specific.length) warnings.push("具体规则可直接放行：" + specific.join("、"))
  }

  const plugins = (await ctx.plugin.list()).data
  const names = plugins.slice(plugins.findIndex(p => p.id === rpc.id) + 1)
    .filter(p => p.source.type !== "builtin" && p.state.status === "active" && p.features.server)
    .map(p => p.id)
  if (names.length) warnings.push("后续插件可能改写决定：" + names.join("、"))
  return warnings
}
