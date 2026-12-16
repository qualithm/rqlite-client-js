import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

import { RqliteClient } from "../../client"
import { ConfigError, ConnectionError, type RqliteClientError } from "../../errors"
import type { Result } from "../../result"
import type { RqliteConfig } from "../../types"
import { settle } from "../settle"

// qualithm/pm#5347: a leader election is waited out, and a write is resent only when nothing was
// applied.

const ROWS = '{"results":[{"columns":["x"],"types":["integer"],"values":[[1]]}]}'
const WRITTEN = '{"results":[{"last_insert_id":1,"rows_affected":1}]}'

const noLeader = (): Response => new Response("leader not found\n", { status: 503 })

function createClient(config: Partial<RqliteConfig> = {}): RqliteClient {
  return new RqliteClient({
    host: "localhost:4001",
    hosts: ["localhost:4003"],
    clusterDiscovery: false,
    ...config
  })
}

/** Answer each fetch with the next response, repeating the last. */
function respondWith(...responses: (() => Response)[]): ReturnType<typeof vi.fn> {
  let n = 0
  const fetchMock = vi.fn(async () =>
    Promise.resolve(responses[Math.min(n++, responses.length - 1)]())
  )
  vi.stubGlobal("fetch", fetchMock)
  return fetchMock
}

/** Run a call to its end under fake timers, and report how long it took. */
async function timed<T>(pending: Promise<T>): Promise<{ result: T; elapsedMs: number }> {
  const started = Date.now()
  let done: { result: T; elapsedMs: number } | undefined
  void pending.then((result) => {
    done = { result, elapsedMs: Date.now() - started }
  })
  while (done === undefined) {
    await vi.advanceTimersByTimeAsync(10)
  }
  return done
}

function connectionError(result: Result<unknown, RqliteClientError>): ConnectionError {
  expect(result.ok).toBe(false)
  const { error } = result as { error: unknown }
  expect(error).toBeInstanceOf(ConnectionError)
  return error as ConnectionError
}

beforeEach(() => {
  vi.useFakeTimers()
})

afterEach(() => {
  vi.useRealTimers()
  vi.unstubAllGlobals()
})

describe("no leader", () => {
  it("retries a read on the next peer after a backoff", async () => {
    const fetchMock = respondWith(noLeader, () => new Response(ROWS))

    const { result, elapsedMs } = await timed(settle(createClient().query("SELECT 1")))

    expect(result.ok).toBe(true)
    expect(elapsedMs).toBeGreaterThanOrEqual(50)
    expect(String(fetchMock.mock.calls[1]?.[0])).toContain("localhost:4003")
  })

  it("retries a write, which rqlite didn't apply", async () => {
    const fetchMock = respondWith(noLeader, () => new Response(WRITTEN))

    const { result } = await timed(settle(createClient().execute("DELETE FROM t")))

    expect(result.ok).toBe(true)
    expect(fetchMock).toHaveBeenCalledTimes(2)
  })

  it("outlasts an election longer than maxRetries quick retries", async () => {
    const started = Date.now()
    const fetchMock = respondWith(() =>
      Date.now() - started < 2_000 ? noLeader() : new Response(WRITTEN)
    )

    const { result } = await timed(settle(createClient({ maxRetries: 1 }).execute("DELETE FROM t")))

    expect(result.ok).toBe(true)
    expect(fetchMock.mock.calls.length).toBeGreaterThan(2)
  })

  it("rejects with the last error when retryBudgetMs runs out", async () => {
    respondWith(noLeader)

    const { result, elapsedMs } = await timed(
      settle(createClient({ retryBudgetMs: 1_500 }).query("SELECT 1"))
    )

    const error = connectionError(result)
    expect(error.status).toBe(503)
    expect(error.body).toContain("leader not found")
    expect(elapsedMs).toBeLessThanOrEqual(1_510)
    expect(elapsedMs).toBeGreaterThan(400)
  })

  it.each([{ maxRetries: 0 }, { retryBudgetMs: 0 }])("doesn't retry with %o", async (config) => {
    const fetchMock = respondWith(noLeader)

    const { result } = await timed(settle(createClient(config).query("SELECT 1")))

    expect(connectionError(result).status).toBe(503)
    expect(fetchMock).toHaveBeenCalledTimes(1)
  })
})

describe("other HTTP errors", () => {
  it.each([
    [500, "leader not found"],
    [502, ""],
    [503, "not ready"],
    [503, "node 2 says: leader not found"],
    [504, ""]
  ])("doesn't resend a write after a %i %j", async (status, body) => {
    const fetchMock = respondWith(() => new Response(body, { status }))

    const { result } = await timed(settle(createClient().execute("DELETE FROM t")))

    expect(connectionError(result).status).toBe(status)
    expect(fetchMock).toHaveBeenCalledTimes(1)
  })

  it.each([502, 503, 504])("retries a read after a %i, up to maxRetries", async (status) => {
    const fetchMock = respondWith(() => new Response("", { status }))

    const { result } = await timed(settle(createClient({ maxRetries: 2 }).query("SELECT 1")))

    expect(connectionError(result).status).toBe(status)
    expect(fetchMock).toHaveBeenCalledTimes(3)
  })

  it.each([400, 404, 500])("doesn't retry a read after a %i", async (status) => {
    const fetchMock = respondWith(() => new Response("", { status }))

    await timed(settle(createClient().query("SELECT 1")))

    expect(fetchMock).toHaveBeenCalledTimes(1)
  })
})

describe("retry budget", () => {
  it("bounds each attempt, not the call, with timeoutMs", async () => {
    const fetchMock = vi.fn(
      async (_url: string, init?: RequestInit) =>
        new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener("abort", () => {
            reject(new DOMException("signal is aborted", "AbortError"))
          })
        })
    )
    vi.stubGlobal("fetch", fetchMock)

    const { result, elapsedMs } = await timed(
      settle(createClient({ timeoutMs: 100, maxRetries: 2 }).query("SELECT 1"))
    )

    expect(connectionError(result).reason).toBe("timeout")
    expect(fetchMock).toHaveBeenCalledTimes(3)
    expect(elapsedMs).toBeGreaterThanOrEqual(300)
  })

  it("caps a retry's timeout at what is left of the budget", async () => {
    const fetchMock = vi.fn(
      async (_url: string, init?: RequestInit) =>
        new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener("abort", () => {
            reject(new DOMException("signal is aborted", "AbortError"))
          })
        })
    )
    vi.stubGlobal("fetch", fetchMock)

    const { result, elapsedMs } = await timed(
      settle(createClient({ timeoutMs: 1_000, retryBudgetMs: 400 }).query("SELECT 1"))
    )

    expect(connectionError(result).reason).toBe("timeout")
    expect(fetchMock).toHaveBeenCalledTimes(2)
    expect(elapsedMs).toBeGreaterThanOrEqual(1_390)
    expect(elapsedMs).toBeLessThanOrEqual(1_420)
  })

  it("refuses a negative retryBudgetMs", () => {
    expect(() => createClient({ retryBudgetMs: -1 })).toThrow(ConfigError)
  })
})
