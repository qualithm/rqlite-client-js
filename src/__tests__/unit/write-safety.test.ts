import { afterEach, describe, expect, it, vi } from "vitest"

import { RqliteClient } from "../../client"
import { ConnectionError, type RqliteClientError } from "../../errors"
import type { Result } from "../../result"
import { settle } from "../settle"

// qualithm/pm#5337: no public way to send a write resends it once it may have been applied.

type Fetch = (url: string, init?: RequestInit) => Promise<Response>

const hang: Fetch = async (_url, init) =>
  new Promise((_resolve, reject) => {
    init?.signal?.addEventListener("abort", () => {
      reject(new DOMException("signal is aborted", "AbortError"))
    })
  })

const failWith =
  (error: Error): Fetch =>
  async () =>
    Promise.reject(error)

const refused = failWith(Object.assign(new Error("connect"), { code: "ECONNREFUSED" }))

const AMBIGUOUS: [name: string, fetch: Fetch][] = [
  ["a timeout", hang],
  ["a dropped socket", failWith(new TypeError("socket hang up"))]
]

type Call = (client: RqliteClient) => Promise<Result<unknown, RqliteClientError>>

const SQL = "INSERT INTO t VALUES(1)"
const WRITES: [name: string, call: Call][] = [
  ["execute", async (client) => settle(client.execute(SQL))],
  ["executeBatch", async (client) => settle(client.executeBatch([SQL]))],
  ["requestBatch", async (client) => settle(client.requestBatch([SQL]))],
  ["post to /db/execute", async (client) => settle(client.post("/db/execute", [SQL]))],
  ["post to /db/request", async (client) => settle(client.post("/db/request", [SQL]))]
]

const RESENDABLE: [name: string, call: Call][] = [
  ["get", async (client) => settle(client.get("/status"))],
  [
    "post with idempotent: true",
    async (client) =>
      settle(client.post("/db/query", ["SELECT 1"], undefined, undefined, { idempotent: true }))
  ]
]

function createClient(timeoutMs = 10): RqliteClient {
  return new RqliteClient({
    host: "localhost:4001",
    clusterDiscovery: false,
    maxRetries: 3,
    retryBaseDelayMs: 0,
    timeoutMs
  })
}

async function attempts(fetch: Fetch, call: Call): Promise<number> {
  const fetchMock = vi.fn(fetch)
  vi.stubGlobal("fetch", fetchMock)
  const result = await call(createClient())
  expect(result.ok).toBe(false)
  expect((result as { error: unknown }).error).toBeInstanceOf(ConnectionError)
  return fetchMock.mock.calls.length
}

afterEach(() => {
  vi.unstubAllGlobals()
})

describe.each(WRITES)("%s", (_name, call) => {
  it.each(AMBIGUOUS)("is sent once when it fails with %s", async (_failure, fetch) => {
    expect(await attempts(fetch, call)).toBe(1)
  })

  it("is retried when the connection was refused", async () => {
    expect(await attempts(refused, call)).toBe(4)
  })
})

describe.each(RESENDABLE)("%s", (_name, call) => {
  it.each(AMBIGUOUS)("is retried after %s", async (_failure, fetch) => {
    expect(await attempts(fetch, call)).toBe(4)
  })
})

describe("raw call timeout", () => {
  it.each<[string, Call]>([
    [
      "get",
      async (client) => settle(client.get("/status", undefined, undefined, { timeoutMs: 10 }))
    ],
    [
      "post",
      async (client) => settle(client.post("/x", {}, undefined, undefined, { timeoutMs: 10 }))
    ]
  ])("bounds a %s attempt", async (_name, call) => {
    vi.stubGlobal("fetch", vi.fn(hang))
    const client = new RqliteClient({ host: "localhost:4001", maxRetries: 0, timeoutMs: 60_000 })

    expect(await call(client)).toMatchObject({ ok: false, error: { reason: "timeout" } })
  })
})
