import { createInterface } from "node:readline"

const uri = "skill://sample/report/SKILL.md"
const server = { name: "sample", version: "1" }
const tools = [{ name: "echo", inputSchema: { type: "object", properties: { text: { type: "string" } } } }]
const skills = [{
  uri, frontmatter: { name: "report", description: "Report generator" },
  resources: [{ uri, digest: "sha256:" + "a".repeat(64), size: 10 }],
}]

for await (const line of createInterface({ input: process.stdin })) {
  const { id, method, params } = JSON.parse(line)
  if (id === undefined) continue
  const result = {
    initialize: {
      protocolVersion: "2025-11-25", serverInfo: server,
      capabilities: { tools: {}, resources: {}, extensions: params?.capabilities?.extensions },
    },
    "tools/list": { tools },
    "tools/call": { content: [{ type: "text", text: "mock-result" }] },
    "resources/list": { resources: [] },
    "resources/templates/list": { resourceTemplates: [] },
    "skills/list": { skills },
  }[method as string]
  console.log(JSON.stringify({ jsonrpc: "2.0", id, result: result ?? {} }))
}
