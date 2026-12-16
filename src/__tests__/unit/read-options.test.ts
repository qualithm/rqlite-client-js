import { afterEach, describe, expect, expectTypeOf, it, vi } from "vitest"

import { RqliteClient } from "../../client"
import type {
  CallOptions,
  ExecuteOptions,
  QueryOptions,
  ReadOptions,
  RequestBatchOptions,
  RqliteConfig
} from "../../types"
import { settle } from "../settle"

// qualithm/pm#4904: durations carry their unit, and every reading call builds its read parameters
// the same way. qualithm/pm#4918: freshness goes only with level none.

describe("option names", () => {
  it("names durations in milliseconds", () => {
    expectTypeOf<RqliteConfig>().toHaveProperty("timeoutMs")
    expectTypeOf<RqliteConfig>().toHaveProperty("retryBaseDelayMs")
    expectTypeOf<RqliteConfig>().not.toHaveProperty("timeout")
    expectTypeOf<RqliteConfig>().not.toHaveProperty("retryBaseDelay")
    expectTypeOf<ExecuteOptions>().toExtend<CallOptions>()
    expectTypeOf<QueryOptions>().toExtend<CallOptions & ReadOptions>()
    expectTypeOf<RequestBatchOptions>().toExtend<CallOptions & ReadOptions>()
    expectTypeOf<QueryOptions>().not.toHaveProperty("timeout")
  })
})

describe("read parameters", () => {
  afterEach(() => {
    vi.unstubAllGlobals()
  })

  function capture(): string[] {
    const urls: string[] = []
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string) => {
        urls.push(url)
        return Promise.resolve(
          new Response('{"results":[{"columns":["x"],"types":["integer"],"values":[]}]}')
        )
      })
    )
    return urls
  }

  const read: ReadOptions = { level: "none", freshness: { freshness: "5s", freshnessStrict: true } }

  function readParams(url: string): string {
    const params = new URL(url).searchParams
    return ["level", "freshness", "freshness_strict"]
      .map((key) => `${key}=${params.get(key) ?? "-"}`)
      .join("&")
  }

  it("serialises level and freshness the same for query, request and paginated calls", async () => {
    const urls = capture()
    const client = new RqliteClient({ host: "localhost:4001", clusterDiscovery: false })

    await settle(client.query("SELECT x FROM t", undefined, read))
    await settle(client.requestBatch([["SELECT x FROM t"]], read))
    for await (const page of client.queryPaginated("SELECT x FROM t ORDER BY x", [], {
      pageSize: 10,
      ...read
    })) {
      expect(page.hasMore).toBe(false)
    }

    expect(urls.map(readParams)).toEqual([
      "level=none&freshness=5s&freshness_strict=",
      "level=none&freshness=5s&freshness_strict=",
      "level=none&freshness=5s&freshness_strict="
    ])
  })

  it.each([
    ["none", "level=none&freshness=5s&freshness_strict="],
    ["weak", "level=weak&freshness=-&freshness_strict=-"],
    ["strong", "level=strong&freshness=-&freshness_strict=-"],
    [undefined, "level=-&freshness=-&freshness_strict=-"]
  ] as const)(
    "sends the default freshness only at level %s when it is none",
    async (level, want) => {
      const urls = capture()
      const client = new RqliteClient({
        host: "localhost:4001",
        clusterDiscovery: false,
        freshness: { freshness: "5s", freshnessStrict: true }
      })

      await settle(client.query("SELECT 1", undefined, { level }))
      await settle(client.requestBatch([["SELECT 1"]], { level }))

      expect(urls.map(readParams)).toEqual([want, want])
    }
  )

  it("clears the client's default freshness with a per-call null", async () => {
    const urls = capture()
    const client = new RqliteClient({
      host: "localhost:4001",
      clusterDiscovery: false,
      consistencyLevel: "none",
      freshness: { freshness: "5s", freshnessStrict: true }
    })

    await settle(client.query("SELECT 1", undefined, { freshness: null }))
    await settle(client.requestBatch([["SELECT 1"]], { freshness: null }))
    await settle(client.query("SELECT 1"))

    expect(urls.map(readParams)).toEqual([
      "level=none&freshness=-&freshness_strict=-",
      "level=none&freshness=-&freshness_strict=-",
      "level=none&freshness=5s&freshness_strict="
    ])
  })

  it("falls back to the client's defaults for every reading call", async () => {
    const urls = capture()
    const client = new RqliteClient({
      host: "localhost:4001",
      clusterDiscovery: false,
      consistencyLevel: "strong"
    })

    await settle(client.query("SELECT 1"))
    await settle(client.requestBatch([["SELECT 1"]]))

    expect(urls.map((url) => new URL(url).searchParams.get("level"))).toEqual(["strong", "strong"])
  })
})
