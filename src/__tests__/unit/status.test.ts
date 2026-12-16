import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

import { RqliteClient } from "../../client"
import { AuthenticationError, ConnectionError } from "../../errors"
import { isErr, isOk, settle } from "../settle"

// =============================================================================
// Helpers
// =============================================================================

type MockResponseInit = {
  ok: boolean
  status: number
  data?: unknown
  text?: string
  headers?: Headers
  jsonError?: Error
}

function mockFetch(response: MockResponseInit): ReturnType<typeof vi.fn> {
  const json =
    response.jsonError !== undefined
      ? vi.fn().mockRejectedValue(response.jsonError)
      : vi.fn().mockResolvedValue(response.data ?? {})
  const text = vi.fn().mockResolvedValue(response.text ?? "")
  const fetchMock = vi.fn().mockResolvedValue({
    ok: response.ok,
    status: response.status,
    json,
    text,
    headers: response.headers ?? new Headers()
  })
  vi.stubGlobal("fetch", fetchMock)
  return fetchMock
}

// =============================================================================
// Tests
// =============================================================================

describe("Cluster Status", () => {
  beforeEach(() => {
    vi.useFakeTimers()
  })

  afterEach(() => {
    vi.restoreAllMocks()
    vi.useRealTimers()
  })

  describe("status()", () => {
    it("returns status object on success", async () => {
      const statusData = {
        build: { version: "v8.0.0", branch: "master", commit: "abc123" },
        http: { addr: "localhost:4001", auth: "disabled" },
        store: { raft: { state: "Leader" } }
      }
      mockFetch({ ok: true, status: 200, data: statusData })
      const client = new RqliteClient({ host: "localhost:4001" })

      const result = await settle(client.status())

      expect(isOk(result)).toBe(true)
      if (result.ok) {
        expect(result.value).toEqual(statusData)
      }
    })

    it("calls GET /status endpoint", async () => {
      const fetchMock = mockFetch({ ok: true, status: 200, data: {} })
      const client = new RqliteClient({ host: "localhost:4001" })

      await settle(client.status())

      expect(fetchMock).toHaveBeenCalledWith(
        "http://localhost:4001/status",
        expect.objectContaining({ method: "GET" })
      )
    })

    it("rejects with AuthenticationError on 401", async () => {
      mockFetch({ ok: false, status: 401 })
      const client = new RqliteClient({ host: "localhost:4001", maxRetries: 0 })

      const result = await settle(client.status())

      expect(isErr(result)).toBe(true)
      if (!result.ok) {
        expect(AuthenticationError.isError(result.error)).toBe(true)
      }
    })

    it("rejects with ConnectionError on network error", async () => {
      vi.stubGlobal("fetch", vi.fn().mockRejectedValue(new TypeError("fetch failed")))
      const client = new RqliteClient({ host: "localhost:4001", maxRetries: 0 })

      const result = await settle(client.status())

      expect(isErr(result)).toBe(true)
      if (!result.ok) {
        expect(ConnectionError.isError(result.error)).toBe(true)
      }
    })
  })

  describe("isLeader()", () => {
    it.each([
      ["Leader", true],
      ["Follower", false],
      ["Candidate", false]
    ])("reads the raft state %s from the configured host's /status", async (state, expected) => {
      const fetchMock = mockFetch({ ok: true, status: 200, data: { store: { raft: { state } } } })
      const client = new RqliteClient({ host: "localhost:4001", hosts: ["localhost:4003"] })

      expect(await settle(client.isLeader())).toEqual({ ok: true, value: expected })
      expect(fetchMock).toHaveBeenCalledTimes(1)
      expect(fetchMock.mock.calls[0]?.[0]).toBe("http://localhost:4001/status")
    })

    it.each([null, {}, { store: null }, { store: { raft: {} } }])(
      "rejects with an error, not false, when the status has no raft state: %j",
      async (data) => {
        vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response(JSON.stringify(data))))
        const client = new RqliteClient({ host: "localhost:4001" })

        const result = await settle(client.isLeader())

        expect(isErr(result)).toBe(true)
        if (!result.ok) {
          expect(result.error.message).toBe("no raft state in status response")
        }
      }
    )

    it("rejects with the error, without asking a peer, when the host is down", async () => {
      const fetchMock = vi.fn().mockRejectedValue(new TypeError("fetch failed"))
      vi.stubGlobal("fetch", fetchMock)
      const client = new RqliteClient({ host: "localhost:4001", hosts: ["localhost:4003"] })

      expect(isErr(await settle(client.isLeader()))).toBe(true)
      expect(fetchMock).toHaveBeenCalledTimes(1)
    })
  })

  describe("ready()", () => {
    it("returns ready on a 200", async () => {
      const fetchMock = vi.fn().mockResolvedValue({
        ok: true,
        status: 200,
        text: vi.fn().mockResolvedValue("[+]node ok\n[+]leader ok\n[+]store ok"),
        headers: new Headers()
      })
      vi.stubGlobal("fetch", fetchMock)
      const client = new RqliteClient({ host: "localhost:4001" })

      const result = await settle(client.ready())

      expect(isOk(result)).toBe(true)
      if (result.ok) {
        expect(result.value.ready).toBe(true)
      }
    })

    it("returns not ready when node returns 503", async () => {
      const fetchMock = vi.fn().mockResolvedValue({
        ok: false,
        status: 503,
        text: vi.fn().mockResolvedValue("[+]node ok\n[+]leader does not exist"),
        headers: new Headers()
      })
      vi.stubGlobal("fetch", fetchMock)
      const client = new RqliteClient({ host: "localhost:4001" })

      const result = await settle(client.ready())

      expect(isOk(result)).toBe(true)
      if (result.ok) {
        expect(result.value.ready).toBe(false)
      }
    })

    it("calls GET /readyz endpoint", async () => {
      const fetchMock = vi.fn().mockResolvedValue({
        ok: true,
        status: 200,
        text: vi.fn().mockResolvedValue("[+]node ok\n[+]leader ok\n[+]store ok"),
        headers: new Headers()
      })
      vi.stubGlobal("fetch", fetchMock)
      const client = new RqliteClient({ host: "localhost:4001" })

      await settle(client.ready())

      expect(fetchMock).toHaveBeenCalledWith(
        "http://localhost:4001/readyz",
        expect.objectContaining({ method: "GET" })
      )
    })

    it("passes noleader query parameter", async () => {
      const fetchMock = vi.fn().mockResolvedValue({
        ok: true,
        status: 200,
        text: vi.fn().mockResolvedValue("[+]node ok\n[+]leader ok\n[+]store ok"),
        headers: new Headers()
      })
      vi.stubGlobal("fetch", fetchMock)
      const client = new RqliteClient({ host: "localhost:4001" })

      await settle(client.ready({ noleader: true }))

      expect(fetchMock).toHaveBeenCalledWith(
        "http://localhost:4001/readyz?noleader=",
        expect.objectContaining({ method: "GET" })
      )
    })

    it("rejects with AuthenticationError on 401", async () => {
      const fetchMock = vi.fn().mockResolvedValue({
        ok: false,
        status: 401,
        text: vi.fn().mockResolvedValue(""),
        headers: new Headers()
      })
      vi.stubGlobal("fetch", fetchMock)
      const client = new RqliteClient({ host: "localhost:4001" })

      const result = await settle(client.ready())

      expect(isErr(result)).toBe(true)
      if (!result.ok) {
        expect(AuthenticationError.isError(result.error)).toBe(true)
      }
    })

    it("rejects with ConnectionError on network error", async () => {
      vi.stubGlobal("fetch", vi.fn().mockRejectedValue(new TypeError("fetch failed")))
      const client = new RqliteClient({ host: "localhost:4001", maxRetries: 0 })

      const result = await settle(client.ready())

      expect(isErr(result)).toBe(true)
      if (!result.ok) {
        expect(ConnectionError.isError(result.error)).toBe(true)
      }
    })

    it("rejects with AuthenticationError on 403", async () => {
      const fetchMock = vi.fn().mockResolvedValue({
        ok: false,
        status: 403,
        text: vi.fn().mockResolvedValue(""),
        headers: new Headers()
      })
      vi.stubGlobal("fetch", fetchMock)
      const client = new RqliteClient({ host: "localhost:4001" })

      const result = await settle(client.ready())

      expect(isErr(result)).toBe(true)
      if (!result.ok) {
        expect(AuthenticationError.isError(result.error)).toBe(true)
      }
    })
    it("sends auth header on readyz endpoint when credentials are provided", async () => {
      const fetchMock = vi.fn().mockResolvedValue({
        ok: true,
        status: 200,
        text: vi.fn().mockResolvedValue("[+]node ok\n[+]leader ok\n[+]store ok"),
        headers: new Headers()
      })
      vi.stubGlobal("fetch", fetchMock)
      const client = new RqliteClient({
        host: "localhost:4001",
        auth: { username: "admin", password: "secret" }
      })

      await settle(client.ready())

      const headers = fetchMock.mock.calls[0]?.[1]?.headers as Record<string, string>
      expect(headers.Authorization).toBe(`Basic ${btoa("admin:secret")}`)
    })

    it("rejects with ConnectionError on timeout", async () => {
      vi.stubGlobal(
        "fetch",
        vi.fn().mockImplementation(async (_url: string, init: RequestInit) => {
          return new Promise((_resolve, reject) => {
            init.signal?.addEventListener("abort", () => {
              reject(new DOMException("signal is aborted", "AbortError"))
            })
          })
        })
      )
      const client = new RqliteClient({ host: "localhost:4001", timeoutMs: 50, maxRetries: 0 })

      const resultPromise = settle(client.ready())
      await vi.advanceTimersByTimeAsync(60)
      const result = await resultPromise

      expect(isErr(result)).toBe(true)
      if (!result.ok) {
        expect(ConnectionError.isError(result.error)).toBe(true)
        expect(result.error.message).toBe("request timed out")
      }
    })
  })

  describe("serverVersion()", () => {
    it("returns version string from status", async () => {
      mockFetch({
        ok: true,
        status: 200,
        data: { build: { version: "v9.4.5", branch: "master" } }
      })
      const client = new RqliteClient({ host: "localhost:4001" })

      const result = await settle(client.serverVersion())

      expect(isOk(result)).toBe(true)
      if (result.ok) {
        expect(result.value).toBe("v9.4.5")
      }
    })

    it("returns undefined when build field is missing", async () => {
      mockFetch({ ok: true, status: 200, data: { http: {} } })
      const client = new RqliteClient({ host: "localhost:4001" })

      const result = await settle(client.serverVersion())

      expect(isOk(result)).toBe(true)
      if (result.ok) {
        expect(result.value).toBeUndefined()
      }
    })

    it("returns undefined when version field is missing", async () => {
      mockFetch({ ok: true, status: 200, data: { build: { branch: "master" } } })
      const client = new RqliteClient({ host: "localhost:4001" })

      const result = await settle(client.serverVersion())

      expect(isOk(result)).toBe(true)
      if (result.ok) {
        expect(result.value).toBeUndefined()
      }
    })

    it("propagates errors from status()", async () => {
      vi.stubGlobal("fetch", vi.fn().mockRejectedValue(new TypeError("fetch failed")))
      const client = new RqliteClient({ host: "localhost:4001", maxRetries: 0 })

      const result = await settle(client.serverVersion())

      expect(isErr(result)).toBe(true)
      if (!result.ok) {
        expect(ConnectionError.isError(result.error)).toBe(true)
      }
    })
  })

  describe("nodes()", () => {
    const nodesResponse = {
      node1: {
        id: "node1",
        api_addr: "http://localhost:4001",
        addr: "localhost:4002",
        leader: true,
        reachable: true,
        time: 0.001
      },
      node2: {
        id: "node2",
        api_addr: "http://localhost:4003",
        addr: "localhost:4004",
        leader: false,
        reachable: true,
        time: 0.002
      }
    }

    it("returns typed cluster nodes", async () => {
      mockFetch({ ok: true, status: 200, data: nodesResponse })
      const client = new RqliteClient({ host: "localhost:4001" })

      const result = await settle(client.nodes())

      expect(isOk(result)).toBe(true)
      if (result.ok) {
        expect(result.value).toHaveLength(2)
        const leader = result.value.find((n) => n.leader)
        expect(leader).toBeDefined()
        expect(leader?.id).toBe("node1")
        expect(leader?.apiAddr).toBe("http://localhost:4001")
        expect(leader?.addr).toBe("localhost:4002")
        expect(leader?.reachable).toBe(true)
        expect(leader?.time).toBe(0.001)
      }
    })

    it("maps voter, version, error and time_s, and leaves apiAddr unset for a down node", async () => {
      mockFetch({
        ok: true,
        status: 200,
        data: {
          "1": {
            id: "1",
            api_addr: "http://localhost:4001",
            addr: "localhost:4002",
            voter: true,
            leader: true,
            reachable: true,
            version: "v8.36.0",
            time: 0.0001,
            time_s: "100µs"
          },
          "2": {
            id: "2",
            api_addr: "http://localhost:4003",
            addr: "localhost:4004",
            voter: false,
            leader: false,
            reachable: true
          },
          "3": {
            addr: "localhost:4006",
            voter: true,
            leader: false,
            reachable: false,
            error: "dial tcp: connection refused"
          }
        }
      })
      const client = new RqliteClient({ host: "localhost:4001" })

      const result = await settle(client.nodes({ nonvoters: true }))

      expect(result.ok && result.value).toEqual([
        {
          id: "1",
          apiAddr: "http://localhost:4001",
          addr: "localhost:4002",
          voter: true,
          leader: true,
          reachable: true,
          version: "v8.36.0",
          error: undefined,
          time: 0.0001,
          timeS: "100µs"
        },
        {
          id: "2",
          apiAddr: "http://localhost:4003",
          addr: "localhost:4004",
          voter: false,
          leader: false,
          reachable: true,
          version: undefined,
          error: undefined,
          time: undefined,
          timeS: undefined
        },
        {
          id: undefined,
          apiAddr: undefined,
          addr: "localhost:4006",
          voter: true,
          leader: false,
          reachable: false,
          version: undefined,
          error: "dial tcp: connection refused",
          time: undefined,
          timeS: undefined
        }
      ])
    })

    it("reads a node with no voter field as a voter", async () => {
      mockFetch({ ok: true, status: 200, data: nodesResponse })
      const client = new RqliteClient({ host: "localhost:4001" })

      const result = await settle(client.nodes())

      expect(result.ok && result.value.every((node) => node.voter)).toBe(true)
    })

    it("maps snake_case fields to camelCase", async () => {
      mockFetch({ ok: true, status: 200, data: nodesResponse })
      const client = new RqliteClient({ host: "localhost:4001" })

      const result = await settle(client.nodes())

      expect(isOk(result)).toBe(true)
      if (result.ok) {
        for (const node of result.value) {
          expect(node).toHaveProperty("apiAddr")
          expect(node).toHaveProperty("addr")
          expect(node).not.toHaveProperty("api_addr")
        }
      }
    })

    it("calls GET /nodes endpoint", async () => {
      const fetchMock = mockFetch({ ok: true, status: 200, data: nodesResponse })
      const client = new RqliteClient({ host: "localhost:4001" })

      await settle(client.nodes())

      expect(fetchMock).toHaveBeenCalledWith(
        "http://localhost:4001/nodes?timeout=8000ms&retries=0",
        expect.objectContaining({ method: "GET" })
      )
    })

    it("passes nonvoters query parameter", async () => {
      const fetchMock = mockFetch({ ok: true, status: 200, data: nodesResponse })
      const client = new RqliteClient({ host: "localhost:4001" })

      await settle(client.nodes({ nonvoters: true }))

      expect(fetchMock).toHaveBeenCalledWith(
        "http://localhost:4001/nodes?timeout=8000ms&retries=0&nonvoters=",
        expect.objectContaining({ method: "GET" })
      )
    })

    it("rejects with AuthenticationError on 401", async () => {
      mockFetch({ ok: false, status: 401 })
      const client = new RqliteClient({ host: "localhost:4001", maxRetries: 0 })

      const result = await settle(client.nodes())

      expect(isErr(result)).toBe(true)
      if (!result.ok) {
        expect(AuthenticationError.isError(result.error)).toBe(true)
      }
    })

    it("rejects with ConnectionError on network error", async () => {
      vi.stubGlobal("fetch", vi.fn().mockRejectedValue(new TypeError("fetch failed")))
      const client = new RqliteClient({ host: "localhost:4001", maxRetries: 0 })

      const result = await settle(client.nodes())

      expect(isErr(result)).toBe(true)
      if (!result.ok) {
        expect(ConnectionError.isError(result.error)).toBe(true)
      }
    })

    it("handles empty nodes response", async () => {
      mockFetch({ ok: true, status: 200, data: {} })
      const client = new RqliteClient({ host: "localhost:4001" })

      const result = await settle(client.nodes())

      expect(isOk(result)).toBe(true)
      if (result.ok) {
        expect(result.value).toHaveLength(0)
      }
    })

    it("handles node without time field", async () => {
      const nodeWithoutTime = {
        node1: {
          id: "node1",
          api_addr: "http://localhost:4001",
          addr: "localhost:4002",
          leader: true,
          reachable: true
        }
      }
      mockFetch({ ok: true, status: 200, data: nodeWithoutTime })
      const client = new RqliteClient({ host: "localhost:4001" })

      const result = await settle(client.nodes())

      expect(isOk(result)).toBe(true)
      if (result.ok) {
        expect(result.value[0].time).toBeUndefined()
      }
    })
  })
})
