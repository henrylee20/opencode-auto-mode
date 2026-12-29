import type { PermissionReply } from "@opencode/client"
import type { Decision } from "./classifier"

const consecutiveLimit = 3
const totalLimit = 20
const cumulative = "Cumulative denial limit reached. "

export class Fallback {
  private counts = new Map<string, { consecutive: number; total: number }>()

  review(root: string, result: Decision): Decision {
    if (result.effect === "ask") return result
    const count = this.counts.get(root) ?? { consecutive: 0, total: 0 }
    if (result.effect === "allow") {
      count.consecutive = 0
      return result
    }
    count.consecutive++
    count.total++
    this.counts.set(root, count)
    if (count.total >= totalLimit) return { effect: "ask", message: cumulative + result.message }
    if (count.consecutive >= consecutiveLimit) return { ...result, effect: "ask" }
    return result
  }

  // A silent allows() probe can produce "ask" without creating a permission request.
  asked(root: string, message?: string) {
    const count = this.counts.get(root)
    if (count && count.total >= totalLimit && message?.startsWith(cumulative)) count.total = 0
  }

  replied(root: string, reply: PermissionReply) {
    if (reply !== "reject") this.counts.delete(root)
  }
}
