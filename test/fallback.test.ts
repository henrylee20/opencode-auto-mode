import { expect, test } from "bun:test"
import { technical } from "../src/classifier"
import { Fallback } from "../src/fallback"
import { finalize } from "../src/table"

const deny = { effect: "deny", message: "Not authorized" } as const
const allow = { effect: "allow" } as const
const ask = { ...deny, effect: "ask" } as const

test("third denial including technical failures asks until classified allow or approval", () => {
  const fallback = new Fallback()
  expect(fallback.review("a", deny)).toBe(deny)
  expect(fallback.review("a", technical)).toBe(technical)
  expect(fallback.review("a", deny)).toEqual(ask)
  expect(fallback.review("b", deny)).toBe(deny)
  fallback.replied("a", "reject")
  expect(fallback.review("a", technical)).toEqual({ ...technical, effect: "ask" })
  expect(fallback.review("a", allow)).toBe(allow)
  expect(fallback.review("a", deny)).toBe(deny)
})

function nineteen() {
  const fallback = new Fallback()
  for (let i = 0; i < 19; i++) {
    expect(fallback.review("root", deny)).toBe(deny)
    fallback.review("root", allow)
  }
  return fallback
}

test("twentieth denial resets the total only when its question is actually issued", () => {
  const fallback = nineteen()
  const result = fallback.review("root", deny)
  expect(result.effect).toBe("ask")
  expect(result.message).toContain(deny.message)
  expect(finalize(result, { action: "webfetch", resources: ["url"], effect: "allow" }).effect).toBe("deny")
  fallback.asked("root", "unrelated request")
  fallback.review("root", allow)
  const next = fallback.review("root", deny)
  expect(next.effect).toBe("ask")
  fallback.asked("root", next.message)
  fallback.replied("root", "reject")
  expect(fallback.review("root", deny)).toBe(deny)
  expect(fallback.review("root", deny)).toEqual(ask)
})

test("once and always reset both counters, rejection leaves them unchanged", () => {
  for (const reply of ["once", "always"] as const) {
    const fallback = nineteen()
    fallback.review("root", deny)
    fallback.replied("root", "reject")
    expect(fallback.review("root", deny).effect).toBe("ask")
    fallback.replied("root", reply)
    expect(fallback.review("root", deny)).toBe(deny)
    expect(fallback.review("root", deny)).toBe(deny)
    expect(fallback.review("root", deny)).toEqual(ask)
  }
})
