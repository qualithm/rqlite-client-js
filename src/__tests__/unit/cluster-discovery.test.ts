import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

import { RqliteClient } from "../../client"
import { ConfigError, ConnectionError } from "../../errors"
import { isErr, isOk, settle } from "../settle"

// =============================================================================
// Helpers
// =============================================================================

type MockResponseInit = {
  ok: boolean
  status: number
  data?: unknown
  headers?: Record<string, string>
}

function createMockResponse(response: MockResponseInit): {
  ok: boolean
  status: number
  json: ReturnType<typeof vi.fn>
  text: ReturnType<typeof vi.fn>
  headers: Headers
} {
  const json = vi.fn().mockResolvedValue(response.data ?? {})
  const text = vi.fn().mockResolvedValue("")
  return {
    ok: response.ok,
    status: response.status,
    json,
    text,
    headers: new Headers(response.headers)
  }
}

const successResponse = (data?: unknown): MockResponseInit => ({
  ok: true,
  status: 200,
  data: data ?? { results: [{ rows_affected: 1, time: 0.001 }] }
})

// A peer that is down refuses the connection, which proves a write never reached it.
const networkError = async (): Promise<never> =>
  Promise.reject(Object.assign(new TypeError("fetch failed"), { code: "ConnectionRefused" }))

// =============================================================================
// Tests
// =============================================================================

describe("Cluster Discovery", () => {
  beforeEach(() => {
    vi.useFakeTimers()
  })

  afterEach(() => {
    vi.restoreAllMocks()
    vi.useRealTimers()
  })

  // ---------------------------------------------------------------------------
  // Seed host list
  // ---------------------------------------------------------------------------

  describe("seed hosts", () => {
    it("builds peer list from host and hosts", async () => {
      // First call fails on primary, succeeds on seed
      const fetchMock = vi
        .fn()
        .mockImplementationOnce(networkError)
        .mockResolvedValueOnce(createMockResponse(successResponse()))
        // Background /nodes discovery call
        .mockResolvedValueOnce(
          createMockResponse({
            ok: true,
            status: 200,
            data: {
              "1": {
                id: "1",
                api_addr: "http://localhost:4001",
                addr: "localhost:4002",
                leader: true,
                reachable: true
              },
              "2": {
                id: "2",
                api_addr: "http://localhost:4003",
                addr: "localhost:4004",
                leader: false,
                reachable: true
              }
            }
          })
        )
      vi.stubGlobal("fetch", fetchMock)

      const client = new RqliteClient({
        host: "localhost:4001",
        hosts: ["localhost:4003"],
        maxRetries: 2,
        retryBaseDelayMs: 0,
        timeoutMs: 1000
      })

      const result = await settle(client.execute("INSERT INTO foo VALUES(1)"))

      expect(isOk(result)).toBe(true)
      // First call went to primary (port 4001), second to seed (port 4003)
      expect(fetchMock.mock.calls[0][0]).toContain("localhost:4001")
      expect(fetchMock.mock.calls[1][0]).toContain("localhost:4003")
    })

    it("deduplicates primary host from hosts array", async () => {
      // Only one unique peer — should not duplicate
      const fetchMock = vi
        .fn()
        .mockImplementationOnce(networkError)
        .mockImplementationOnce(networkError)
        .mockImplementationOnce(networkError)
        .mockImplementationOnce(networkError)
      vi.stubGlobal("fetch", fetchMock)

      const client = new RqliteClient({
        host: "localhost:4001",
        hosts: ["localhost:4001"], // duplicate of primary
        maxRetries: 2,
        retryBaseDelayMs: 0,
        timeoutMs: 100
      })

      const result = await settle(client.execute("INSERT INTO foo VALUES(1)"))

      expect(isErr(result)).toBe(true)
      // With only 1 unique peer, all 3 attempts (0 + maxRetries) should hit the same host
      for (const call of fetchMock.mock.calls) {
        expect(call[0]).toContain("localhost:4001")
      }
    })

    it("tries all seeds before exhausting retries", async () => {
      const fetchMock = vi
        .fn()
        .mockImplementationOnce(networkError) // localhost:4001
        .mockImplementationOnce(networkError) // localhost:4003
        .mockImplementationOnce(networkError) // localhost:4005 (wraps back)
        .mockImplementationOnce(networkError)
      vi.stubGlobal("fetch", fetchMock)

      const client = new RqliteClient({
        host: "localhost:4001",
        hosts: ["localhost:4003", "localhost:4005"],
        maxRetries: 2,
        retryBaseDelayMs: 0,
        timeoutMs: 100
      })

      const result = await settle(client.execute("INSERT INTO foo VALUES(1)"))

      expect(isErr(result)).toBe(true)
      if (!result.ok) {
        expect(ConnectionError.isError(result.error)).toBe(true)
      }
      // Three attempts across three peers
      expect(fetchMock).toHaveBeenCalledTimes(3)
      expect(fetchMock.mock.calls[0][0]).toContain("localhost:4001")
      expect(fetchMock.mock.calls[1][0]).toContain("localhost:4003")
      expect(fetchMock.mock.calls[2][0]).toContain("localhost:4005")
    })

    it("succeeds with no hosts config (single peer)", async () => {
      const fetchMock = vi
        .fn()
        .mockResolvedValueOnce(createMockResponse(successResponse()))
        .mockResolvedValueOnce(createMockResponse({ ok: true, status: 200, data: {} })) // /nodes
      vi.stubGlobal("fetch", fetchMock)

      const client = new RqliteClient({ host: "localhost:4001" })

      const result = await settle(client.execute("INSERT INTO foo VALUES(1)"))

      expect(isOk(result)).toBe(true)
      expect(fetchMock.mock.calls[0][0]).toContain("localhost:4001")
    })
  })

  // ---------------------------------------------------------------------------
  // Background peer refresh
  // ---------------------------------------------------------------------------

  describe("background peer refresh", () => {
    it("calls /nodes after a successful request", async () => {
      const nodesData = {
        "1": {
          id: "1",
          api_addr: "http://localhost:4001",
          addr: "localhost:4002",
          leader: true,
          reachable: true
        },
        "2": {
          id: "2",
          api_addr: "http://localhost:4003",
          addr: "localhost:4004",
          leader: false,
          reachable: true
        }
      }

      const fetchMock = vi
        .fn()
        .mockResolvedValueOnce(createMockResponse(successResponse()))
        .mockResolvedValueOnce(createMockResponse({ ok: true, status: 200, data: nodesData }))
      vi.stubGlobal("fetch", fetchMock)

      const client = new RqliteClient({
        host: "localhost:4001",
        clusterDiscovery: true
      })

      await settle(client.execute("INSERT INTO foo VALUES(1)"))

      // Flush background promises
      await vi.runAllTimersAsync()

      expect(fetchMock).toHaveBeenCalledTimes(2)
      expect(fetchMock.mock.calls[1][0]).toContain("/nodes")
    })

    it("does not call /nodes when clusterDiscovery is false", async () => {
      const fetchMock = vi.fn().mockResolvedValueOnce(createMockResponse(successResponse()))
      vi.stubGlobal("fetch", fetchMock)

      const client = new RqliteClient({
        host: "localhost:4001",
        clusterDiscovery: false
      })

      await settle(client.execute("INSERT INTO foo VALUES(1)"))

      await vi.runAllTimersAsync()

      // Only the actual request — no /nodes call
      expect(fetchMock).toHaveBeenCalledTimes(1)
    })

    it("silently ignores /nodes failures during discovery", async () => {
      const fetchMock = vi
        .fn()
        .mockResolvedValueOnce(createMockResponse(successResponse()))
        .mockRejectedValueOnce(new TypeError("fetch failed")) // /nodes fails
      vi.stubGlobal("fetch", fetchMock)

      const client = new RqliteClient({
        host: "localhost:4001",
        clusterDiscovery: true
      })

      // Should not throw
      await expect(settle(client.execute("INSERT INTO foo VALUES(1)"))).resolves.toBeDefined()
      await vi.runAllTimersAsync()
    })

    it("silently ignores non-ok /nodes response during discovery", async () => {
      const fetchMock = vi
        .fn()
        .mockResolvedValueOnce(createMockResponse(successResponse()))
        .mockResolvedValueOnce(createMockResponse({ ok: false, status: 503 })) // /nodes returns 503
      vi.stubGlobal("fetch", fetchMock)

      const client = new RqliteClient({
        host: "localhost:4001",
        clusterDiscovery: true
      })

      // Should not throw even when /nodes returns non-ok
      await expect(settle(client.execute("INSERT INTO foo VALUES(1)"))).resolves.toBeDefined()
      await vi.runAllTimersAsync()

      expect(fetchMock).toHaveBeenCalledTimes(2)
    })

    it("skips a down node that has no api_addr", async () => {
      const nodesData = {
        "2": {
          id: "2",
          api_addr: "localhost:4003",
          addr: "localhost:4004",
          leader: true,
          reachable: true
        },
        "3": {
          addr: "localhost:4006",
          leader: false,
          reachable: false,
          error: "connection refused"
        }
      }
      const fetchMock = vi
        .fn()
        .mockResolvedValueOnce(createMockResponse(successResponse()))
        .mockResolvedValueOnce(createMockResponse({ ok: true, status: 200, data: nodesData }))
        .mockImplementation(networkError)
      vi.stubGlobal("fetch", fetchMock)

      const client = new RqliteClient({
        host: "localhost:4001",
        clusterDiscovery: true,
        maxRetries: 3,
        retryBaseDelayMs: 0
      })

      await settle(client.execute("INSERT INTO foo VALUES(1)"))
      await vi.runAllTimersAsync()
      await settle(client.execute("INSERT INTO foo VALUES(2)"))

      const urls = fetchMock.mock.calls.slice(2).map((call) => String(call[0]))
      expect(urls.some((url) => url.includes("localhost:4003"))).toBe(true)
      expect(urls.every((url) => !url.includes("undefined") && !url.includes("4006"))).toBe(true)
    })

    it("keeps the peer list when the /nodes body is past the size cap", async () => {
      const nodesData = {
        "2": {
          id: "2",
          api_addr: "http://localhost:4003",
          addr: "localhost:4004",
          leader: true,
          reachable: true
        }
      }
      const fetchMock = vi
        .fn()
        .mockResolvedValueOnce(createMockResponse(successResponse()))
        .mockResolvedValueOnce(new Response(JSON.stringify(nodesData) + " ".repeat(8192)))
        .mockImplementationOnce(networkError)
        .mockResolvedValueOnce(createMockResponse(successResponse()))
        .mockResolvedValue(createMockResponse({ ok: false, status: 503 }))
      vi.stubGlobal("fetch", fetchMock)

      const client = new RqliteClient({
        host: "localhost:4001",
        clusterDiscovery: true,
        maxRetries: 3,
        retryBaseDelayMs: 0,
        maxResponseBytes: 4096
      })

      await settle(client.execute("INSERT INTO foo VALUES(1)"))
      await vi.runAllTimersAsync()
      await settle(client.execute("INSERT INTO foo VALUES(2)"))

      expect(fetchMock.mock.calls[3]?.[0] as string).toContain("localhost:4001")
    })

    it("aborts discovery request when timeout fires", async () => {
      const fetchMock = vi
        .fn()
        .mockResolvedValueOnce(createMockResponse(successResponse()))
        .mockImplementationOnce(async (_url: string, init: RequestInit) => {
          // Hang until the signal fires
          return new Promise((_resolve, reject) => {
            const signal = init.signal!
            signal.addEventListener("abort", () => {
              reject(new DOMException("Aborted", "AbortError"))
            })
          })
        })
      vi.stubGlobal("fetch", fetchMock)

      const client = new RqliteClient({
        host: "localhost:4001",
        clusterDiscovery: true,
        timeoutMs: 100
      })

      // Should not throw — discovery is fire-and-forget
      await expect(settle(client.execute("INSERT INTO foo VALUES(1)"))).resolves.toBeDefined()

      // Advance past the discovery timeout so controller.abort() fires
      await vi.advanceTimersByTimeAsync(200)
    })

    it("updates peer list after discovery", async () => {
      const nodesData = {
        "1": {
          id: "1",
          api_addr: "http://localhost:4001",
          addr: "localhost:4002",
          leader: true,
          reachable: true
        },
        "2": {
          id: "2",
          api_addr: "http://localhost:4003",
          addr: "localhost:4004",
          leader: false,
          reachable: true
        },
        "3": {
          id: "3",
          api_addr: "http://localhost:4005",
          addr: "localhost:4006",
          leader: false,
          reachable: true
        }
      }

      const fetchMock = vi
        .fn()
        // First execute — succeeds
        .mockResolvedValueOnce(createMockResponse(successResponse()))
        // Background /nodes
        .mockResolvedValueOnce(createMockResponse({ ok: true, status: 200, data: nodesData }))
        // Second execute — primary fails, rotates to discovered peer
        .mockImplementationOnce(networkError)
        .mockResolvedValueOnce(createMockResponse(successResponse()))
        // Background /nodes again
        .mockResolvedValueOnce(createMockResponse({ ok: true, status: 200, data: nodesData }))
      vi.stubGlobal("fetch", fetchMock)

      const client = new RqliteClient({
        host: "localhost:4001",
        clusterDiscovery: true,
        maxRetries: 3,
        retryBaseDelayMs: 0
      })

      await settle(client.execute("INSERT INTO foo VALUES(1)"))
      await vi.runAllTimersAsync()

      const result = await settle(client.execute("INSERT INTO foo VALUES(2)"))
      expect(isOk(result)).toBe(true)

      // After discovery, the second execute's retry should use a discovered peer
      const retryUrl = fetchMock.mock.calls[3]?.[0] as string
      expect(retryUrl.includes("localhost:4003") || retryUrl.includes("localhost:4005")).toBe(true)
    })

    it("filters unreachable nodes from discovered peers", async () => {
      const nodesData = {
        "1": {
          id: "1",
          api_addr: "http://localhost:4001",
          addr: "localhost:4002",
          leader: true,
          reachable: true
        },
        "2": {
          id: "2",
          api_addr: "http://localhost:4003",
          addr: "localhost:4004",
          leader: false,
          reachable: false
        }
      }

      const fetchMock = vi
        .fn()
        .mockResolvedValueOnce(createMockResponse(successResponse()))
        .mockResolvedValueOnce(createMockResponse({ ok: true, status: 200, data: nodesData }))
        .mockImplementationOnce(networkError)
        .mockResolvedValueOnce(createMockResponse(successResponse()))
        .mockResolvedValueOnce(createMockResponse({ ok: true, status: 200, data: nodesData }))
      vi.stubGlobal("fetch", fetchMock)

      const client = new RqliteClient({
        host: "localhost:4001",
        clusterDiscovery: true,
        maxRetries: 3,
        retryBaseDelayMs: 0
      })

      await settle(client.execute("INSERT INTO foo VALUES(1)"))
      await vi.runAllTimersAsync()

      const result = await settle(client.execute("INSERT INTO foo VALUES(2)"))
      expect(isOk(result)).toBe(true)

      // Unreachable node (4003) should NOT appear in retry attempts
      for (const call of fetchMock.mock.calls) {
        const url = call[0] as string
        if (url.includes("/db/")) {
          expect(url).not.toContain("localhost:4003")
        }
      }
    })
  })

  // ---------------------------------------------------------------------------
  // clusterDiscovery: false
  // ---------------------------------------------------------------------------

  describe("clusterDiscovery disabled", () => {
    // Seeds stay the failover pool when discovery is off; an empty hosts pins the client to host.
    it("fails over from host to each seed in order when discovery is off", async () => {
      const fetchMock = vi
        .fn()
        .mockImplementationOnce(networkError)
        .mockImplementationOnce(networkError)
        .mockImplementationOnce(networkError)
      vi.stubGlobal("fetch", fetchMock)

      const client = new RqliteClient({
        host: "localhost:4001",
        hosts: ["localhost:4003", "localhost:4005"],
        clusterDiscovery: false,
        maxRetries: 2,
        retryBaseDelayMs: 0,
        timeoutMs: 100
      })

      const result = await settle(client.execute("INSERT INTO foo VALUES(1)"))

      expect(isErr(result)).toBe(true)
      expect(fetchMock.mock.calls.map(([url]) => String(url))).toEqual([
        "http://localhost:4001/db/execute?blob_array=",
        "http://localhost:4003/db/execute?blob_array=",
        "http://localhost:4005/db/execute?blob_array="
      ])
    })

    it("talks only to host when discovery is off and hosts is empty", async () => {
      const fetchMock = vi
        .fn()
        .mockImplementationOnce(networkError)
        .mockImplementationOnce(networkError)
        .mockImplementationOnce(networkError)
      vi.stubGlobal("fetch", fetchMock)

      const client = new RqliteClient({
        host: "localhost:4001",
        clusterDiscovery: false,
        maxRetries: 2,
        retryBaseDelayMs: 0,
        timeoutMs: 100
      })

      await settle(client.execute("INSERT INTO foo VALUES(1)"))

      expect(new Set(fetchMock.mock.calls.map(([url]) => String(url)))).toEqual(
        new Set(["http://localhost:4001/db/execute?blob_array="])
      )
    })

    it("rejects after maxRetries when all peers fail", async () => {
      const fetchMock = vi.fn().mockImplementation(networkError)
      vi.stubGlobal("fetch", fetchMock)

      const client = new RqliteClient({
        host: "localhost:4001",
        clusterDiscovery: false,
        maxRetries: 1,
        retryBaseDelayMs: 0,
        timeoutMs: 100
      })

      const result = await settle(client.execute("INSERT INTO foo VALUES(1)"))

      expect(isErr(result)).toBe(true)
      if (!result.ok) {
        expect(ConnectionError.isError(result.error)).toBe(true)
      }
    })
  })

  // ---------------------------------------------------------------------------
  // tls: true refuses plaintext peers
  // ---------------------------------------------------------------------------

  describe("tls scheme enforcement", () => {
    const mixedNodes = {
      "1": {
        id: "1",
        api_addr: "https://localhost:4001",
        addr: "localhost:4002",
        leader: true,
        reachable: true
      },
      "2": {
        id: "2",
        api_addr: "https://localhost:4003",
        addr: "localhost:4004",
        leader: false,
        reachable: true
      },
      "3": {
        id: "3",
        api_addr: "http://attacker.example:4001",
        addr: "attacker.example:4002",
        leader: false,
        reachable: true
      }
    }

    it("throws a ConfigError naming an http:// seed on a tls client", () => {
      let thrown: unknown
      try {
        new RqliteClient({
          host: "localhost:4001",
          hosts: ["localhost:4003", "http://seed:4001"],
          tls: true,
          clusterDiscovery: false
        })
      } catch (error) {
        thrown = error
      }

      expect(ConfigError.isError(thrown)).toBe(true)
      expect((thrown as Error).message).toContain("http://seed:4001")
    })

    it("accepts bare and https:// seeds on a tls client", async () => {
      const fetchMock = vi
        .fn()
        .mockImplementationOnce(networkError)
        .mockImplementationOnce(networkError)
        .mockResolvedValueOnce(createMockResponse(successResponse()))
      vi.stubGlobal("fetch", fetchMock)

      const client = new RqliteClient({
        host: "localhost:4001",
        hosts: ["localhost:4003", "https://localhost:4005"],
        tls: true,
        clusterDiscovery: false,
        maxRetries: 2,
        retryBaseDelayMs: 0
      })

      const result = await settle(client.execute("INSERT INTO foo VALUES(1)"))

      expect(isOk(result)).toBe(true)
      expect(fetchMock.mock.calls.map((call) => call[0] as string)).toEqual([
        "https://localhost:4001/db/execute?blob_array=",
        "https://localhost:4003/db/execute?blob_array=",
        "https://localhost:4005/db/execute?blob_array="
      ])
    })

    it("skips an http:// discovered peer and never fails over to it", async () => {
      const logger = { warn: vi.fn() }
      const fetchMock = vi
        .fn()
        // First execute succeeds and triggers discovery
        .mockResolvedValueOnce(createMockResponse(successResponse()))
        .mockResolvedValueOnce(createMockResponse({ ok: true, status: 200, data: mixedNodes }))
        // Every later request fails, so failover walks the whole peer list
        .mockImplementation(networkError)
      vi.stubGlobal("fetch", fetchMock)

      const client = new RqliteClient({
        host: "localhost:4001",
        tls: true,
        maxRetries: 5,
        retryBaseDelayMs: 0,
        auth: { username: "admin", password: "secret" },
        logger
      })

      await settle(client.execute("INSERT INTO foo VALUES(1)"))
      await vi.runAllTimersAsync()

      const result = await settle(client.execute("INSERT INTO foo VALUES(2)"))
      expect(isErr(result)).toBe(true)

      const urls = fetchMock.mock.calls.map((call) => call[0] as string)
      for (const url of urls) {
        expect(url.startsWith("https:")).toBe(true)
      }
      // Failover reached the https peer, so the list was refreshed with it.
      expect(urls.slice(2)).toContain("https://localhost:4003/db/execute?blob_array=")
      // The primary stays first.
      expect(urls[2]).toBe("https://localhost:4001/db/execute?blob_array=")
      expect(logger.warn).toHaveBeenCalledTimes(1)
      expect(logger.warn).toHaveBeenCalledWith("peer_skipped_insecure_scheme", {
        peers: ["http://attacker.example:4001"]
      })
    })

    it("logs every skipped peer in a single warning", async () => {
      const logger = { warn: vi.fn() }
      const nodes = {
        ...mixedNodes,
        "4": {
          id: "4",
          api_addr: "http://localhost:4009",
          addr: "localhost:4010",
          leader: false,
          reachable: true
        }
      }
      const fetchMock = vi
        .fn()
        .mockResolvedValueOnce(createMockResponse(successResponse()))
        .mockResolvedValueOnce(createMockResponse({ ok: true, status: 200, data: nodes }))
      vi.stubGlobal("fetch", fetchMock)

      const client = new RqliteClient({ host: "localhost:4001", tls: true, logger })

      await settle(client.execute("INSERT INTO foo VALUES(1)"))
      await vi.runAllTimersAsync()

      expect(logger.warn).toHaveBeenCalledTimes(1)
      expect(logger.warn).toHaveBeenCalledWith("peer_skipped_insecure_scheme", {
        peers: ["http://attacker.example:4001", "http://localhost:4009"]
      })
    })

    it("skips the peer silently when no logger is given", async () => {
      const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined)
      const error = vi.spyOn(console, "error").mockImplementation(() => undefined)
      const log = vi.spyOn(console, "log").mockImplementation(() => undefined)
      const fetchMock = vi
        .fn()
        .mockResolvedValueOnce(createMockResponse(successResponse()))
        .mockResolvedValueOnce(createMockResponse({ ok: true, status: 200, data: mixedNodes }))
        .mockImplementation(networkError)
      vi.stubGlobal("fetch", fetchMock)

      const client = new RqliteClient({
        host: "localhost:4001",
        tls: true,
        maxRetries: 5,
        retryBaseDelayMs: 0
      })

      await settle(client.execute("INSERT INTO foo VALUES(1)"))
      await vi.runAllTimersAsync()
      expect(isErr(await settle(client.execute("INSERT INTO foo VALUES(2)")))).toBe(true)

      for (const call of fetchMock.mock.calls) {
        expect((call[0] as string).startsWith("https:")).toBe(true)
      }
      expect(warn).not.toHaveBeenCalled()
      expect(error).not.toHaveBeenCalled()
      expect(log).not.toHaveBeenCalled()
    })

    it("keeps http:// seeds and discovered peers on a non-tls client", async () => {
      const logger = { warn: vi.fn() }
      const nodes = {
        "1": {
          id: "1",
          api_addr: "http://localhost:4001",
          addr: "localhost:4002",
          leader: true,
          reachable: true
        },
        "2": {
          id: "2",
          api_addr: "http://localhost:4007",
          addr: "localhost:4008",
          leader: false,
          reachable: true
        }
      }
      const fetchMock = vi
        .fn()
        // Primary fails, http:// seed answers, then discovery runs against it
        .mockImplementationOnce(networkError)
        .mockResolvedValueOnce(createMockResponse(successResponse()))
        .mockResolvedValueOnce(createMockResponse({ ok: true, status: 200, data: nodes }))
        // The failed primary is passed over, and the discovered http:// peer answers
        .mockResolvedValueOnce(createMockResponse(successResponse()))
        .mockResolvedValue(createMockResponse({ ok: true, status: 200, data: nodes }))
      vi.stubGlobal("fetch", fetchMock)

      const client = new RqliteClient({
        host: "localhost:4001",
        hosts: ["http://localhost:4003"],
        tls: false,
        maxRetries: 3,
        retryBaseDelayMs: 0,
        logger
      })

      expect(isOk(await settle(client.execute("INSERT INTO foo VALUES(1)")))).toBe(true)
      await vi.runAllTimersAsync()
      expect(isOk(await settle(client.execute("INSERT INTO foo VALUES(2)")))).toBe(true)

      const urls = fetchMock.mock.calls.map((call) => call[0] as string)
      expect(urls[1]).toBe("http://localhost:4003/db/execute?blob_array=")
      expect(urls[3]).toBe("http://localhost:4007/db/execute?blob_array=")
      expect(logger.warn).not.toHaveBeenCalled()
    })
  })
})
