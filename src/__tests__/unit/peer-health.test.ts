import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

import { RqliteClient } from "../../client"
import { PeerHealth } from "../../peer-health"
import type { RqliteConfig } from "../../types"
import { settle } from "../settle"

// qualithm/pm#5329: a peer that is down is passed over, not waited on by every request.

const ROWS = '{"results":[{"columns":["x"],"types":["integer"],"values":[[1]]}]}'
const WRITTEN = '{"results":[{"last_insert_id":1,"rows_affected":1}]}'
const TIMEOUT_MS = 300

/** A cluster whose nodes hang while listed in `hung`; records each request's `host path`. */
function cluster(...hung: string[]): { down: Set<string>; requests: string[] } {
  const down = new Set(hung)
  const requests: string[] = []
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string, init?: RequestInit) => {
      const { host, pathname } = new URL(url)
      requests.push(`${host} ${pathname}`)
      if (!down.has(host)) {
        return Promise.resolve(new Response(pathname === "/db/execute" ? WRITTEN : ROWS))
      }
      return new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener("abort", () => {
          reject(new DOMException("signal is aborted", "AbortError"))
        })
      })
    })
  )
  return { down, requests }
}

function createClient(config: Partial<RqliteConfig> = {}): RqliteClient {
  return new RqliteClient({
    host: "a:4001",
    hosts: ["b:4001"],
    clusterDiscovery: false,
    timeoutMs: TIMEOUT_MS,
    ...config
  })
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

beforeEach(() => {
  vi.useFakeTimers()
})

afterEach(() => {
  vi.useRealTimers()
  vi.unstubAllGlobals()
})

describe("a hung first peer", () => {
  it("costs one read a timeout, and later reads go straight to the next peer", async () => {
    const { requests } = cluster("a:4001")
    const client = createClient()

    expect((await timed(settle(client.query("SELECT 1")))).result.ok).toBe(true)
    const second = await timed(settle(client.query("SELECT 1")))
    const third = await timed(settle(client.query("SELECT 1")))

    expect(second.result.ok && third.result.ok).toBe(true)
    expect(Math.max(second.elapsedMs, third.elapsedMs)).toBeLessThan(TIMEOUT_MS)
    expect(requests).toEqual(["a:4001", "b:4001", "b:4001", "b:4001"].map((h) => `${h} /db/query`))
  })

  it("fails one write as ambiguous, and the next write succeeds on the next peer", async () => {
    const { requests } = cluster("a:4001")
    const client = createClient()

    expect((await timed(settle(client.execute("DELETE FROM t")))).result).toMatchObject({
      ok: false,
      error: { outcomeUnknown: true }
    })
    expect((await timed(settle(client.execute("DELETE FROM t")))).result.ok).toBe(true)
    expect(requests).toEqual(["a:4001 /db/execute", "b:4001 /db/execute"])
  })

  it("is probed by one request after its cool-down, and preferred again once it answers", async () => {
    const { down, requests } = cluster("a:4001")
    const client = createClient()
    await timed(settle(client.query("SELECT 1")))
    down.clear()
    await vi.advanceTimersByTimeAsync(1_000)
    requests.length = 0

    await Promise.all([
      timed(settle(client.query("SELECT 1"))),
      timed(settle(client.query("SELECT 1")))
    ])
    expect(requests).toEqual(["a:4001 /db/query", "b:4001 /db/query"])

    await timed(settle(client.query("SELECT 1")))
    expect(requests.at(-1)).toBe("a:4001 /db/query")
  })

  it("is still tried when every peer is failing", async () => {
    const { down, requests } = cluster("a:4001", "b:4001")
    const client = createClient({ maxRetries: 1 })
    expect((await timed(settle(client.query("SELECT 1")))).result.ok).toBe(false)
    down.clear()
    requests.length = 0

    expect((await timed(settle(client.query("SELECT 1")))).result.ok).toBe(true)
    expect(requests).toEqual(["a:4001 /db/query"])
  })

  it("isn't blamed for a caller's abort or an HTTP error", async () => {
    const { down, requests } = cluster("a:4001")
    const client = createClient()
    const controller = new AbortController()
    const pending = settle(client.query("SELECT 1", undefined, { signal: controller.signal }))
    controller.abort()
    await pending
    down.clear()

    await timed(settle(client.query("SELECT 1")))
    expect(requests).toEqual(["a:4001 /db/query", "a:4001 /db/query"])
  })

  it("isn't blamed for a ready() check's short timeout", async () => {
    const { down, requests } = cluster("a:4001")
    const client = createClient()
    await timed(settle(client.ready({ timeoutMs: 10 })))
    down.clear()

    await timed(settle(client.query("SELECT 1")))
    expect(requests.at(-1)).toBe("a:4001 /db/query")
  })

  it("is passed over when it hangs behind a redirect", async () => {
    const requests: string[] = []
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string, init?: RequestInit) => {
        const { host } = new URL(url)
        requests.push(host)
        if (host === "b:4001") {
          return new Promise<Response>((_resolve, reject) => {
            init?.signal?.addEventListener("abort", () => {
              reject(new DOMException("signal is aborted", "AbortError"))
            })
          })
        }
        return Promise.resolve(
          host === "a:4001" && requests.length === 1
            ? new Response("", {
                status: 301,
                headers: { Location: "http://b:4001/db/query" }
              })
            : new Response(ROWS)
        )
      })
    )
    const client = createClient({ hosts: ["b:4001", "c:4001"] })

    await timed(settle(client.query("SELECT 1")))

    const { peerHealth } = client as unknown as { peerHealth: PeerHealth }
    expect(peerHealth.order(["http://b:4001", "http://c:4001"])).toEqual([
      "http://c:4001",
      "http://b:4001"
    ])
  })
})

describe("PeerHealth", () => {
  it("doubles the cool-down with each failure in a row, up to 30 seconds", async () => {
    const health = new PeerHealth()
    for (const expected of [1_000, 2_000, 4_000, 8_000, 16_000, 30_000, 30_000]) {
      health.failed("a")
      await vi.advanceTimersByTimeAsync(expected - 1)
      expect(health.order(["a", "b"])).toEqual(["b", "a"])
      await vi.advanceTimersByTimeAsync(1)
      expect(health.order(["a", "b"])).toEqual(["a", "b"])
    }
  })

  it("orders failing peers by which is due first", async () => {
    const health = new PeerHealth()
    health.failed("a")
    health.failed("a")
    await vi.advanceTimersByTimeAsync(10)
    health.failed("b")

    expect(health.order(["a", "b", "c"])).toEqual(["c", "b", "a"])
  })

  it("forgets peers that left the list", () => {
    const health = new PeerHealth()
    health.failed("a")
    health.failed("b")
    health.keep(["b"])

    expect(health.order(["a", "b"])).toEqual(["a", "b"])
    expect(health.order(["b", "c"])).toEqual(["c", "b"])
  })
})
