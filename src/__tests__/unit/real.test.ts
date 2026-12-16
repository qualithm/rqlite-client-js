import { afterEach, describe, expect, it, vi } from "vitest"

import { real, RqliteClient, RqliteError, SqlReal } from "../../index"
import { stringifyJson } from "../../json"
import { settle } from "../settle"

function captureBodies(): (string | undefined)[] {
  const bodies: (string | undefined)[] = []
  vi.stubGlobal(
    "fetch",
    vi.fn(async (_url: string, init?: RequestInit) => {
      bodies.push(init?.body as string | undefined)
      return Promise.resolve(
        new Response('{"results":[{"columns":["x"],"types":["real"],"values":[[1.5]]}]}')
      )
    })
  )
  return bodies
}

describe("real", () => {
  afterEach(() => {
    vi.unstubAllGlobals()
  })

  it("sends real(3), real(-0) and real(1.5) with a fractional part in the request body", async () => {
    const bodies = captureBodies()
    const client = new RqliteClient({ host: "localhost:4001", clusterDiscovery: false })

    await settle(client.query("SELECT ? / 2, ?, ?", [real(3), real(-0), real(1.5)]))

    expect(bodies[0]).toBe('[["SELECT ? / 2, ?, ?",3.0,-0.0,1.5]]')
  })

  it.each([
    [3, "3.0"],
    [-0, "-0.0"],
    [0, "0.0"],
    [1.5, "1.5"],
    [-42, "-42.0"],
    [1e21, "1e+21"],
    [5e-7, "5e-7"]
  ])("encodes real(%d) as %s", (value, text) => {
    expect(stringifyJson([["SELECT ? / 2", real(value)]])).toBe(`[["SELECT ? / 2",${text}]]`)
  })

  it("encodes reals inside named parameters and statement objects", () => {
    expect(stringifyJson([["SELECT :x", { x: real(2) }]])).toBe('[["SELECT :x",{"x":2.0}]]')
    expect(stringifyJson({ params: [real(7), 7, 1n] })).toBe('{"params":[7.0,7,1]}')
  })

  it("leaves a plain whole number as an integer", () => {
    expect(stringifyJson([["SELECT ?", 3]])).toBe('[["SELECT ?",3]]')
  })

  it.each([Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY])(
    "rejects %d",
    (value) => {
      expect(() => real(value)).toThrow(RqliteError)
    }
  )

  it("is a frozen SqlReal", () => {
    const value = real(3)
    expect(value).toBeInstanceOf(SqlReal)
    expect(value.value).toBe(3)
    expect(Object.isFrozen(value)).toBe(true)
  })
})
