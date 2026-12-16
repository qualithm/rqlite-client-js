import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

import { RqliteClient } from "../../client"
import { ConfigError } from "../../errors"
import { settle } from "../settle"

// qualithm/pm#5320: discovery refreshes, retries a failure, and keeps the configured seeds.

const ROWS = '{"results":[{"columns":["x"],"types":["integer"],"values":[[1]]}]}'

type Node = { id: string; api_addr: string; addr: string; leader: boolean; reachable: boolean }

function node(port: number, reachable = true): Node {
  return {
    id: String(port),
    api_addr: `http://localhost:${String(port)}`,
    addr: `localhost:${String(port + 1)}`,
    leader: port === 4001,
    reachable
  }
}

/** A fetch that answers queries, and /nodes from a queue of status-and-body pairs. */
function cluster(nodes: [number, Node[]][]): ReturnType<typeof vi.fn> {
  const fetchMock = vi.fn(async (url: string) => {
    if (new URL(url).pathname === "/nodes") {
      const [status, list] =
        nodes.length > 1 ? (nodes.shift() ?? [500, []]) : (nodes[0] ?? [500, []])
      const body = Object.fromEntries(list.map((n) => [n.id, n]))
      return Promise.resolve(new Response(JSON.stringify(body), { status }))
    }
    return Promise.resolve(new Response(ROWS))
  })
  vi.stubGlobal("fetch", fetchMock)
  return fetchMock
}

function peersOf(client: RqliteClient): string[] {
  return (client as unknown as { peers: string[] }).peers
}

/** Wait until no discovery is running. */
async function settled(client: RqliteClient): Promise<void> {
  await vi.waitFor(() => {
    expect((client as unknown as { discoveryRun: unknown }).discoveryRun).toBeUndefined()
  })
}

function nodesCalls(fetchMock: ReturnType<typeof vi.fn>): number {
  return fetchMock.mock.calls.filter((call) => String(call[0]).includes("/nodes")).length
}

describe("discovery refresh", () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["Date"] })
    vi.setSystemTime(0)
  })

  afterEach(() => {
    vi.useRealTimers()
    vi.unstubAllGlobals()
  })

  it("retries a failed first discovery on a later request and then adopts the peers", async () => {
    const fetchMock = cluster([
      [503, []],
      [200, [node(4001), node(4003)]]
    ])
    const client = new RqliteClient({ host: "localhost:4001" })

    await settle(client.query("SELECT 1"))
    await vi.waitFor(() => {
      expect(nodesCalls(fetchMock)).toBe(1)
    })
    await settled(client)
    expect(peersOf(client)).toEqual(["http://localhost:4001"])

    // Not due again straight away, but due after the failure backoff. vi.waitFor moves the fake
    // clock, so times are relative to now.
    await settle(client.query("SELECT 1"))
    expect(nodesCalls(fetchMock)).toBe(1)
    vi.setSystemTime(Date.now() + 2_000)
    await settle(client.query("SELECT 1"))
    await vi.waitFor(() => {
      expect(peersOf(client)).toEqual(["http://localhost:4001", "http://localhost:4003"])
    })
  })

  it("adds a node that becomes reachable on the next scheduled refresh", async () => {
    const fetchMock = cluster([
      [200, [node(4001), node(4003), node(4005, false)]],
      [200, [node(4001), node(4003), node(4005)]]
    ])
    const client = new RqliteClient({ host: "localhost:4001", discoveryRefreshMs: 30_000 })

    await settle(client.query("SELECT 1"))
    await vi.waitFor(() => {
      expect(peersOf(client)).toEqual(["http://localhost:4001", "http://localhost:4003"])
    })
    await settled(client)

    const refreshedAt = Date.now()
    vi.setSystemTime(refreshedAt + 1_000)
    await settle(client.query("SELECT 1"))
    expect(nodesCalls(fetchMock)).toBe(1)

    vi.setSystemTime(refreshedAt + 31_000)
    await settle(client.query("SELECT 1"))
    await vi.waitFor(() => {
      expect(peersOf(client)).toEqual([
        "http://localhost:4001",
        "http://localhost:4003",
        "http://localhost:4005"
      ])
    })
  })

  it("keeps the configured host and seeds after discovery", async () => {
    cluster([[200, [node(4003), node(4001)]]])
    const client = new RqliteClient({ host: "localhost:4001", hosts: ["localhost:4009"] })

    await settle(client.query("SELECT 1"))

    await vi.waitFor(() => {
      expect(peersOf(client)).toEqual([
        "http://localhost:4001",
        "http://localhost:4003",
        "http://localhost:4009"
      ])
    })
  })

  it("orders and filters discovered peers with peerFilter, keeping host first and seeds last", async () => {
    cluster([[200, [node(4001), node(4003), node(4005), node(4007)]]])
    const client = new RqliteClient({
      host: "localhost:4001",
      hosts: ["localhost:4009"],
      peerFilter: (peers) => peers.filter((p) => !p.endsWith(":4005")).reverse()
    })

    await settle(client.query("SELECT 1"))

    await vi.waitFor(() => {
      expect(peersOf(client)).toEqual([
        "http://localhost:4001",
        "http://localhost:4007",
        "http://localhost:4003",
        "http://localhost:4009"
      ])
    })
  })

  it("rediscovers at once after a request fails over to another node", async () => {
    let primaryDown = false
    const fetchMock = vi.fn(async (url: string) => {
      const parsed = new URL(url)
      if (primaryDown && parsed.port === "4001") {
        return Promise.reject(new TypeError("fetch failed"))
      }
      if (parsed.pathname === "/nodes") {
        const body = { "1": node(4001), "3": node(4003) }
        return Promise.resolve(new Response(JSON.stringify(body)))
      }
      return Promise.resolve(new Response(ROWS))
    })
    vi.stubGlobal("fetch", fetchMock)
    const client = new RqliteClient({ host: "localhost:4001", retryBaseDelayMs: 0 })

    await settle(client.query("SELECT 1"))
    await vi.waitFor(() => {
      expect(peersOf(client)).toHaveLength(2)
    })
    await settled(client)
    expect(nodesCalls(fetchMock)).toBe(1)

    primaryDown = true
    vi.setSystemTime(5_000)
    expect((await settle(client.query("SELECT 1"))).ok).toBe(true)

    await vi.waitFor(() => {
      expect(nodesCalls(fetchMock)).toBe(3)
    })
    const nodesUrls = fetchMock.mock.calls
      .map((c) => new URL(c[0]))
      .filter((url) => url.pathname === "/nodes")
      .map((url) => url.origin)
    expect(nodesUrls.slice(1)).toEqual(["http://localhost:4001", "http://localhost:4003"])
  })

  it.each([0, -1, Number.NaN])("rejects a discoveryRefreshMs of %d", (value) => {
    expect(() => new RqliteClient({ host: "localhost:4001", discoveryRefreshMs: value })).toThrow(
      ConfigError
    )
  })

  it("doesn't treat following a leader redirect as a failover", async () => {
    const fetchMock = vi.fn(async (url: string) => {
      const parsed = new URL(url)
      if (parsed.pathname === "/nodes") {
        return Promise.resolve(new Response(JSON.stringify({ "1": node(4001), "3": node(4003) })))
      }
      if (parsed.port === "4003") {
        return Promise.resolve(
          new Response(null, {
            status: 301,
            headers: { Location: `http://localhost:4001${parsed.pathname}` }
          })
        )
      }
      return Promise.resolve(new Response(ROWS))
    })
    vi.stubGlobal("fetch", fetchMock)
    const client = new RqliteClient({ host: "localhost:4003", discoveryRefreshMs: 3_600_000 })

    for (let i = 0; i < 5; i++) {
      vi.setSystemTime(Date.now() + 1_500)
      expect((await settle(client.query("SELECT 1"))).ok).toBe(true)
      await settled(client)
    }

    expect(nodesCalls(fetchMock)).toBe(1)
  })

  it("rediscovers after a failover at most once a second", async () => {
    let primaryDown = false
    const fetchMock = vi.fn(async (url: string) => {
      const parsed = new URL(url)
      if (parsed.pathname === "/nodes") {
        return Promise.resolve(new Response(JSON.stringify({ "1": node(4001), "3": node(4003) })))
      }
      if (primaryDown && parsed.port === "4001") {
        return Promise.reject(new TypeError("fetch failed"))
      }
      return Promise.resolve(new Response(ROWS))
    })
    vi.stubGlobal("fetch", fetchMock)
    const client = new RqliteClient({ host: "localhost:4001", retryBaseDelayMs: 0 })
    await settle(client.query("SELECT 1"))
    await settled(client)

    primaryDown = true
    const start = Date.now() + 5_000
    vi.setSystemTime(start)
    await settle(client.query("SELECT 1"))
    await settled(client)
    vi.setSystemTime(start + 500)
    await settle(client.query("SELECT 1"))
    await settled(client)
    expect(nodesCalls(fetchMock)).toBe(2)

    vi.setSystemTime(start + 1_500)
    await settle(client.query("SELECT 1"))
    await settled(client)
    expect(nodesCalls(fetchMock)).toBe(3)
  })

  it("drops peerFilter entries that aren't URLs or are plaintext on a tls client", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string) =>
        Promise.resolve(
          new URL(url).pathname === "/nodes"
            ? new Response(
                JSON.stringify({
                  "1": { ...node(4001), api_addr: "https://localhost:4001" },
                  "3": { ...node(4003), api_addr: "https://localhost:4003" }
                })
              )
            : new Response(ROWS)
        )
      )
    )
    const warn = vi.fn()
    const client = new RqliteClient({
      host: "localhost:4001",
      tls: true,
      logger: { warn },
      peerFilter: (peers) => [
        ...peers,
        "localhost:4005",
        "http://localhost:9999",
        42 as unknown as string
      ]
    })

    await settle(client.query("SELECT 1"))
    await settled(client)

    expect(peersOf(client)).toEqual(["https://localhost:4001", "https://localhost:4003"])
    expect(warn).toHaveBeenCalledWith("peer_filter_rejected", {
      peers: ["localhost:4005", "http://localhost:9999", 42]
    })
  })

  it("keeps the discovered peers when peerFilter throws", async () => {
    cluster([[200, [node(4001), node(4003)]]])
    const warn = vi.fn()
    const client = new RqliteClient({
      host: "localhost:4001",
      logger: { warn },
      peerFilter: () => {
        throw new Error("boom")
      }
    })

    await settle(client.query("SELECT 1"))
    await settled(client)

    expect(peersOf(client)).toEqual(["http://localhost:4001", "http://localhost:4003"])
    expect(warn).toHaveBeenCalledWith("peer_filter_failed", expect.anything())
  })
})
