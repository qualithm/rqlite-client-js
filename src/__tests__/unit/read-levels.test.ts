import { describe, expect, expectTypeOf, it, vi } from "vitest"

import { RqliteClient } from "../../client"
import type { ConsistencyLevel, FetchFunction, FreshnessOptions } from "../../types"
import { settle } from "../settle"

// qualithm/pm#5346: every read level rqlite has can be named, and reaches it.

const LEVELS: ConsistencyLevel[] = ["none", "weak", "linearizable", "strong", "auto"]
const FRESHNESS: FreshnessOptions = { freshness: "1s", freshnessStrict: true }

async function sentParams(
  level: ConsistencyLevel,
  method: "query" | "requestBatch"
): Promise<URLSearchParams> {
  const fetchMock = vi.fn<FetchFunction>(async () =>
    Promise.resolve(new Response('{"results":[{"columns":["1"],"types":[""],"values":[[1]]}]}'))
  )
  const client = new RqliteClient({
    host: "localhost:4001",
    clusterDiscovery: false,
    fetch: fetchMock,
    freshness: FRESHNESS
  })
  const result =
    method === "query"
      ? await settle(client.query("SELECT 1", undefined, { level }))
      : await settle(client.requestBatch(["SELECT 1"], { level }))
  expect(result.ok).toBe(true)
  return new URL(fetchMock.mock.calls[0]?.[0] as string).searchParams
}

describe("consistency levels", () => {
  it("are the five rqlite has", () => {
    expectTypeOf<ConsistencyLevel>().toEqualTypeOf<
      "none" | "weak" | "linearizable" | "strong" | "auto"
    >()
  })

  it.each(LEVELS)("sends %s as the level of a query and a request", async (level) => {
    expect((await sentParams(level, "query")).get("level")).toBe(level)
    expect((await sentParams(level, "requestBatch")).get("level")).toBe(level)
  })

  it.each(LEVELS)("sends freshness with %s only if the read may be stale", async (level) => {
    const params = await sentParams(level, "query")

    expect(params.get("freshness")).toBe(level === "none" || level === "auto" ? "1s" : null)
    expect(params.has("freshness_strict")).toBe(level === "none" || level === "auto")
  })
})
