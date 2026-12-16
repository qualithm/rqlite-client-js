import { afterEach, describe, expect, it, vi } from "vitest"

import { RqliteClient } from "../../client"
import {
  AuthenticationError,
  ConnectionError,
  QueryError,
  type RqliteClientError,
  RqliteError
} from "../../errors"
import * as api from "../../index"

// qualithm/pm#5338: a failure crosses the public API as a thrown typed error, never as a result.

type Call = (client: RqliteClient) => Promise<unknown>

const CALLS: [name: string, call: Call][] = [
  ["get", async (client) => client.get("/status")],
  ["post", async (client) => client.post("/db/query", [])],
  ["execute", async (client) => client.execute("DELETE FROM t")],
  ["execute, queued", async (client) => client.execute("DELETE FROM t", [], { queue: true })],
  ["executeBatch", async (client) => client.executeBatch(["DELETE FROM t"])],
  ["query", async (client) => client.query("SELECT 1")],
  ["queryBatch", async (client) => client.queryBatch(["SELECT 1"])],
  ["queryPaginated", async (client) => client.queryPaginated("SELECT 1", []).next()],
  ["requestBatch", async (client) => client.requestBatch(["SELECT 1"])],
  ["status", async (client) => client.status()],
  ["serverVersion", async (client) => client.serverVersion()],
  ["ready", async (client) => client.ready()],
  ["isLeader", async (client) => client.isLeader()],
  ["nodes", async (client) => client.nodes()]
]

function respondWith(make: () => Response): RqliteClient {
  vi.stubGlobal(
    "fetch",
    vi.fn(async () => Promise.resolve(make()))
  )
  return new RqliteClient({ host: "localhost:4001", clusterDiscovery: false, maxRetries: 0 })
}

afterEach(() => {
  vi.unstubAllGlobals()
})

describe.each(CALLS)("%s", (_name, call) => {
  it.each<[number, new (message: string) => RqliteClientError]>([
    [401, AuthenticationError],
    [500, ConnectionError]
  ])("throws a typed error for an HTTP %i", async (status, expected) => {
    const client = respondWith(() => new Response("", { status }))

    const failure = call(client)

    await expect(failure).rejects.toBeInstanceOf(expected)
    await expect(failure).rejects.toBeInstanceOf(RqliteError)
  })
})

describe("the public API", () => {
  it("throws rqlite's own error for a failed statement", async () => {
    const client = respondWith(() => new Response('{"results":[{"error":"no such table: t"}]}'))

    await expect(client.query("SELECT * FROM t")).rejects.toMatchObject({
      tag: "QueryError",
      message: "no such table: t"
    })
    await expect(client.queryPaginated("SELECT * FROM t").next()).rejects.toBeInstanceOf(QueryError)
  })

  it("refuses bad arguments by rejecting, not by throwing before the promise", async () => {
    const client = respondWith(() => new Response("{}"))

    const pending = [
      client.get("http://elsewhere/status"),
      client.execute("DELETE FROM t", [], { wait: true }),
      client.query("SELECT ?", [NaN])
    ]

    for (const result of await Promise.allSettled(pending)) {
      expect(result).toMatchObject({ status: "rejected", reason: expect.any(RqliteError) })
    }
  })

  it("reports no version for a status that isn't an object", async () => {
    expect(await respondWith(() => new Response("null")).serverVersion()).toBeUndefined()
  })

  it("exports no result type or helper", () => {
    for (const name of ["ok", "err", "isOk", "isErr", "unwrap"]) {
      expect(api).not.toHaveProperty(name)
    }
  })
})
