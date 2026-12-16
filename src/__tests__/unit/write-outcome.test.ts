import { afterEach, describe, expect, it, vi } from "vitest"

import { RqliteClient } from "../../client"
import { ConnectionError, QueryError, type RqliteClientError } from "../../errors"
import type { Result } from "../../result"
import type { CallOptions, RqliteConfig } from "../../types"
import { settle } from "../settle"

// qualithm/pm#5349: a failed write says whether it may have been applied.

type Fetch = (url: string, init?: RequestInit) => Promise<Response>

const answer =
  (body: string, init?: ResponseInit): Fetch =>
  async () =>
    Promise.resolve(new Response(body, init))

const failWith =
  (error: Error): Fetch =>
  async () =>
    Promise.reject(error)

const hang: Fetch = async (_url, init) =>
  new Promise((_resolve, reject) => {
    init?.signal?.addEventListener("abort", () => {
      reject(new DOMException("signal is aborted", "AbortError"))
    })
  })

const refusedConnection = Object.assign(new Error("connect"), { code: "ECONNREFUSED" })
const reset = Object.assign(new Error("read"), { code: "ECONNRESET" })

function createClient(config: Partial<RqliteConfig> = {}): RqliteClient {
  return new RqliteClient({
    host: "localhost:4001",
    clusterDiscovery: false,
    maxRetries: 0,
    timeoutMs: 20,
    ...config
  })
}

type Call = (
  client: RqliteClient,
  options?: CallOptions
) => Promise<Result<unknown, RqliteClientError>>

const WRITES: [name: string, call: Call][] = [
  ["execute", async (client, options) => settle(client.execute("DELETE FROM t", [], options))],
  [
    "executeBatch",
    async (client, options) => settle(client.executeBatch(["DELETE FROM t"], options))
  ],
  [
    "requestBatch",
    async (client, options) => settle(client.requestBatch(["DELETE FROM t"], options))
  ]
]

const query: Call = async (client, options) => settle(client.query("SELECT 1", undefined, options))

const UNKNOWN: [name: string, fetch: Fetch][] = [
  ["a timeout", hang],
  ["a reset", failWith(reset)],
  ["a network error", failWith(new TypeError("fetch failed"))],
  ["an HTTP 500", answer("", { status: 500 })],
  ["a 503 that isn't a missing leader", answer("not ready", { status: 503 })],
  ["an unparseable body", answer("<html>")],
  ["a malformed body", answer('{"results":"x"}')],
  ["a body with no results", answer("{}")],
  ["too few results", answer('{"results":[]}')],
  ["a lost leadership", answer('{"error":"leadership lost while committing log"}')]
]

const NOT_APPLIED: [name: string, fetch: Fetch][] = [
  ["a refused connection", failWith(refusedConnection)],
  ["a missing leader", answer("leader not found\n", { status: 503 })],
  ["an HTTP 400", answer("bad request", { status: 400 })],
  [
    "a redirect to an unknown host",
    answer("", { status: 301, headers: { Location: "http://elsewhere:4001/db/execute" } })
  ]
]

async function outcomeUnknown(fetch: Fetch, call: Call): Promise<boolean> {
  vi.stubGlobal("fetch", vi.fn(fetch))
  const result = await call(createClient())
  expect(result.ok).toBe(false)
  const { error } = result as { error: RqliteClientError }
  if (!ConnectionError.isError(error) && !QueryError.isError(error)) {
    throw new Error(`unexpected ${error.tag}`)
  }
  return error.outcomeUnknown
}

afterEach(() => {
  vi.unstubAllGlobals()
})

describe.each(WRITES)("%s outcome", (_name, call) => {
  it.each(UNKNOWN)("is unknown after %s", async (_failure, fetch) => {
    expect(await outcomeUnknown(fetch, call)).toBe(true)
  })

  it.each(NOT_APPLIED)("is known not applied after %s", async (_failure, fetch) => {
    expect(await outcomeUnknown(fetch, call)).toBe(false)
  })

  it("is unknown when the caller aborts an attempt already sent", async () => {
    vi.stubGlobal("fetch", vi.fn(hang))
    const controller = new AbortController()

    const pending = call(createClient({ timeoutMs: 5_000 }), { signal: controller.signal })
    controller.abort()

    expect(await pending).toMatchObject({ error: { reason: "aborted", outcomeUnknown: true } })
  })

  it("is known not applied when the caller aborts between retries of a refused connection", async () => {
    const fetchMock = vi.fn(failWith(refusedConnection))
    vi.stubGlobal("fetch", fetchMock)
    const controller = new AbortController()

    const pending = call(createClient({ maxRetries: 3, retryBaseDelayMs: 5_000 }), {
      signal: controller.signal
    })
    await vi.waitFor(() => {
      expect(fetchMock).toHaveBeenCalledTimes(1)
    })
    await new Promise((resolve) => setTimeout(resolve, 5))
    controller.abort()

    expect(await pending).toMatchObject({ error: { reason: "aborted", outcomeUnknown: false } })
  })
})

describe("read outcome", () => {
  it.each([...UNKNOWN, ...NOT_APPLIED])("is never unknown: %s", async (_failure, fetch) => {
    expect(await outcomeUnknown(fetch, query)).toBe(false)
  })
})

describe("a queued write's reply without a sequence number", () => {
  it("has an unknown outcome", async () => {
    vi.stubGlobal("fetch", vi.fn(answer('{"results":[]}')))

    const result = await settle(createClient().execute("DELETE FROM t", [], { queue: true }))

    expect(result).toMatchObject({ ok: false, error: { outcomeUnknown: true } })
  })
})
