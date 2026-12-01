import fc from "fast-check"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

import { createRqliteClient, RqliteClient } from "../../client"
import { AuthenticationError, ConnectionError } from "../../errors"
import { isErr, isOk } from "../../result"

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

/** Stub `fetch` with one response per call, repeating the last once exhausted. */
function mockFetchSequence(responses: MockResponseInit[]): ReturnType<typeof vi.fn> {
  let call = 0
  const fetchMock = vi.fn().mockImplementation(async () => {
    const response = responses[Math.min(call, responses.length - 1)]
    call++
    return Promise.resolve({
      ok: response.ok,
      status: response.status,
      json: vi.fn().mockResolvedValue(response.data ?? {}),
      text: vi.fn().mockResolvedValue(response.text ?? ""),
      headers: response.headers ?? new Headers()
    })
  })
  vi.stubGlobal("fetch", fetchMock)
  return fetchMock
}

// =============================================================================
// Tests
// =============================================================================

describe("RqliteClient", () => {
  beforeEach(() => {
    vi.useFakeTimers()
  })

  afterEach(() => {
    vi.restoreAllMocks()
    vi.useRealTimers()
  })

  describe("constructor", () => {
    it("builds HTTP base URL without TLS", () => {
      const fetchMock = mockFetch({ ok: true, status: 200 })
      const client = new RqliteClient({ host: "localhost:4001" })
      void client.get("/status")
      expect(fetchMock).toHaveBeenCalledWith(
        expect.stringContaining("http://localhost:4001/status"),
        expect.any(Object)
      )
    })

    it("builds HTTPS base URL with TLS", () => {
      const fetchMock = mockFetch({ ok: true, status: 200 })
      const client = new RqliteClient({ host: "localhost:4001", tls: true })
      void client.get("/status")
      expect(fetchMock).toHaveBeenCalledWith(
        expect.stringContaining("https://localhost:4001/status"),
        expect.any(Object)
      )
    })
  })

  // qualithm/pm#4894: a body of unexpected shape is an error result, never a thrown TypeError.
  describe("malformed response bodies", () => {
    const clientReturning = (body: string): RqliteClient =>
      new RqliteClient({
        host: "localhost:4001",
        clusterDiscovery: false,
        maxRetries: 0,
        fetch: vi.fn().mockImplementation(async () => Promise.resolve(new Response(body)))
      })

    const calls: [string, (client: RqliteClient) => Promise<unknown>][] = [
      ["execute", async (client) => client.execute("INSERT INTO t VALUES(1)")],
      ["query", async (client) => client.query("SELECT 1")],
      [
        "requestBatch",
        async (client) => client.requestBatch([["SELECT 1"], ["INSERT INTO t VALUES(1)"]])
      ]
    ]
    const bodies = [
      "null",
      '{"results":5}',
      '{"results":"abc"}',
      '{"results":[null]}',
      '{"results":[{"values":[1]}]}',
      "[]"
    ]

    for (const [name, call] of calls) {
      it.each(bodies)(`${name} returns a ConnectionError for %s`, async (body) => {
        const result = (await call(clientReturning(body))) as { ok: boolean; error?: unknown }
        expect(result.ok).toBe(false)
        expect(result.error).toBeInstanceOf(ConnectionError)
      })
    }

    it('reports {"results":"abc"} from execute as malformed, not as a write', async () => {
      const result = await clientReturning('{"results":"abc"}').execute("INSERT INTO t VALUES(1)")
      expect(isErr(result) && result.error.message).toBe("malformed execute response")
    })

    it.each(["null", '{"a":null}', '{"a":{"api_addr":1,"reachable":true}}', "[]"])(
      "nodes returns a ConnectionError for %s",
      async (body) => {
        const result = await clientReturning(body).nodes()
        expect(isErr(result) && result.error.message).toBe("malformed nodes response")
      }
    )

    it("never throws on arbitrary JSON", async () => {
      await fc.assert(
        fc.asyncProperty(fc.json(), async (body) => {
          const client = clientReturning(body)
          for (const [, call] of calls) {
            await call(client)
          }
          await client.nodes()
        }),
        { numRuns: 200 }
      )
    })
  })

  describe("response size cap", () => {
    /** A streamed body of `size` bytes, counting how many chunks were pulled. */
    function streamed(size: number, status = 200): { response: Response; pulled: () => number } {
      const chunk = new Uint8Array(1024).fill(120)
      let sent = 0
      let pulls = 0
      const body = new ReadableStream<Uint8Array>({
        pull(controller) {
          pulls++
          if (sent >= size) {
            controller.close()
            return
          }
          const next = chunk.subarray(0, Math.min(chunk.byteLength, size - sent))
          sent += next.byteLength
          controller.enqueue(next)
        }
      })
      return { response: new Response(body, { status }), pulled: () => pulls }
    }

    const clientFor = (response: Response, maxResponseBytes?: number): RqliteClient =>
      new RqliteClient({
        host: "localhost:4001",
        clusterDiscovery: false,
        maxRetries: 0,
        maxResponseBytes,
        fetch: vi.fn().mockResolvedValue(response)
      })

    it("refuses a 200 body past the cap without reading all of it", async () => {
      const { response, pulled } = streamed(1024 * 1024)
      const result = await clientFor(response, 4096).status()

      expect(isErr(result)).toBe(true)
      if (isErr(result)) {
        expect(result.error).toBeInstanceOf(ConnectionError)
        expect(result.error.message).toBe("response too large")
      }
      expect(pulled()).toBeLessThan(16)
    })

    it("refuses a body whose Content-Length is past the cap before reading it", async () => {
      const response = new Response("{}", { headers: { "content-length": "999999" } })
      const result = await clientFor(response, 4096).status()

      expect(isErr(result) && result.error.message).toBe("response too large")
    })

    it("reads a body within the cap", async () => {
      const response = new Response(JSON.stringify({ store: { ready: true } }))
      const result = await clientFor(response, 4096).status()

      expect(isOk(result) && result.value).toEqual({ store: { ready: true } })
    })

    it("keeps a non-2xx body out of the message and truncates it on a separate field", async () => {
      const { response } = streamed(1024 * 1024, 502)
      const result = await clientFor(response).status()

      expect(isErr(result)).toBe(true)
      if (isErr(result) && result.error instanceof ConnectionError) {
        expect(result.error.message).toBe("rqlite returned HTTP 502")
        expect(result.error.body).toBe("x".repeat(256))
      }
    })

    it("leaves body unset for an empty non-2xx response", async () => {
      const result = await clientFor(new Response("", { status: 500 })).status()

      expect(isErr(result) && result.error instanceof ConnectionError && result.error.body).toBe(
        undefined
      )
    })

    it("refuses a readyz body past the cap", async () => {
      const { response } = streamed(1024 * 1024)
      const result = await clientFor(response, 4096).ready()

      expect(isErr(result) && result.error.message).toBe("response too large")
    })

    it("truncates a non-2xx body from a fetch that gives no body stream", async () => {
      const fetchMock = vi.fn().mockResolvedValue({
        ok: false,
        status: 503,
        body: null,
        text: vi.fn().mockResolvedValue("y".repeat(1000)),
        headers: new Headers()
      })
      const client = new RqliteClient({
        host: "localhost:4001",
        clusterDiscovery: false,
        maxRetries: 0,
        fetch: fetchMock
      })

      const result = await client.status()

      expect(isErr(result) && result.error instanceof ConnectionError && result.error.body).toBe(
        "y".repeat(256)
      )
    })

    it("refuses a readyz body past the cap from a fetch that gives no body stream", async () => {
      const fetchMock = vi.fn().mockResolvedValue({
        ok: true,
        status: 200,
        body: null,
        text: vi.fn().mockResolvedValue("z".repeat(5000)),
        headers: new Headers()
      })
      const client = new RqliteClient({
        host: "localhost:4001",
        clusterDiscovery: false,
        maxRetries: 0,
        maxResponseBytes: 4096,
        fetch: fetchMock
      })

      expect(isErr(await client.ready())).toBe(true)
    })
  })

  describe("get and post paths", () => {
    const foreign = [
      "//evil.example/x",
      "https://evil.example/y",
      "/\\evil.example/z",
      "status",
      "http:evil.example",
      "//[not-a-host"
    ]

    it.each(foreign)("refuses %s without sending a request", async (path) => {
      const fetchMock = vi.fn()
      const client = new RqliteClient({
        host: "localhost:4001",
        auth: { username: "u", password: "p" },
        fetch: fetchMock,
        clusterDiscovery: false
      })

      const got = await client.get(path)
      const posted = await client.post(path, ["SELECT 1"])

      for (const result of [got, posted]) {
        expect(isErr(result)).toBe(true)
        if (isErr(result)) {
          expect(result.error).toBeInstanceOf(ConnectionError)
          expect(result.error.message).toBe("path is not relative to the node")
        }
      }
      expect(fetchMock).not.toHaveBeenCalled()
    })

    it("sends a relative path to the node", async () => {
      const fetchMock = mockFetch({ ok: true, status: 200, data: { results: [] } })
      const client = new RqliteClient({ host: "localhost:4001", clusterDiscovery: false })

      expect(isOk(await client.get("/status", { pretty: "true" }))).toBe(true)
      expect(isOk(await client.post("/db/execute", ["SELECT 1"]))).toBe(true)

      expect(fetchMock).toHaveBeenCalledWith(
        "http://localhost:4001/status?pretty=true",
        expect.any(Object)
      )
      expect(fetchMock).toHaveBeenCalledWith("http://localhost:4001/db/execute", expect.any(Object))
    })
  })

  describe("custom fetch", () => {
    it("uses custom fetch when provided", async () => {
      const customFetch = vi.fn().mockResolvedValue({
        ok: true,
        status: 200,
        json: vi.fn().mockResolvedValue({ store: {} }),
        text: vi.fn().mockResolvedValue(""),
        headers: new Headers()
      }) as unknown as typeof fetch

      const client = new RqliteClient({
        host: "localhost:4001",
        fetch: customFetch,
        clusterDiscovery: false
      })

      await client.get("/status")

      expect(customFetch).toHaveBeenCalledTimes(1)
      expect(customFetch).toHaveBeenCalledWith(
        expect.stringContaining("http://localhost:4001/status"),
        expect.any(Object)
      )
    })

    it("accepts a plain wrapper function without a cast", async () => {
      const seen: unknown[] = []
      const client = new RqliteClient({
        host: "localhost:4001",
        // The README's mTLS shape: a wrapper has none of the static members
        // the global fetch carries, so this line is what the type must accept.
        fetch: async (input, init) => {
          seen.push([init?.method, input])
          return Promise.resolve(new Response(JSON.stringify({ store: {} }), { status: 200 }))
        },
        clusterDiscovery: false
      })

      await client.get("/status")

      expect(seen).toEqual([["GET", expect.stringContaining("http://localhost:4001/status")]])
    })

    it("passes headers and body through custom fetch", async () => {
      const customFetch = vi.fn().mockResolvedValue({
        ok: true,
        status: 200,
        json: vi.fn().mockResolvedValue({ results: [{ last_insert_id: 1, rows_affected: 1 }] }),
        text: vi.fn().mockResolvedValue(""),
        headers: new Headers()
      }) as unknown as typeof fetch

      const client = new RqliteClient({
        host: "localhost:4001",
        auth: { username: "admin", password: "secret" },
        fetch: customFetch
      })

      await client.execute("INSERT INTO foo VALUES(1)")

      const opts = (customFetch as unknown as ReturnType<typeof vi.fn>).mock.calls[0]?.[1]
      expect(opts?.headers?.Authorization).toBe(`Basic ${btoa("admin:secret")}`)
      expect(opts?.headers?.["Content-Type"]).toBe("application/json")
      expect(opts?.body).toBeDefined()
    })

    it("falls back to global fetch when not provided", async () => {
      const globalFetchMock = mockFetch({ ok: true, status: 200 })
      const client = new RqliteClient({ host: "localhost:4001", clusterDiscovery: false })

      await client.get("/status")

      expect(globalFetchMock).toHaveBeenCalledTimes(1)
    })
  })

  describe("authentication", () => {
    it("sends basic auth header when credentials are provided", async () => {
      const fetchMock = mockFetch({ ok: true, status: 200 })
      const client = new RqliteClient({
        host: "localhost:4001",
        auth: { username: "admin", password: "secret" }
      })

      await client.get("/status")

      const headers = fetchMock.mock.calls[0]?.[1]?.headers as Record<string, string>
      expect(headers.Authorization).toBe(`Basic ${btoa("admin:secret")}`)
    })

    it("does not send auth header when no credentials", async () => {
      const fetchMock = mockFetch({ ok: true, status: 200 })
      const client = new RqliteClient({ host: "localhost:4001" })

      await client.get("/status")

      const headers = fetchMock.mock.calls[0]?.[1]?.headers as Record<string, string>
      expect(headers.Authorization).toBeUndefined()
    })

    it("returns AuthenticationError on 401", async () => {
      mockFetch({ ok: false, status: 401 })
      const client = new RqliteClient({ host: "localhost:4001" })

      const result = await client.get("/status")

      expect(isErr(result)).toBe(true)
      if (!result.ok) {
        expect(AuthenticationError.isError(result.error)).toBe(true)
        expect(result.error.message).toBe("unauthorized")
      }
    })

    it("returns AuthenticationError on 403", async () => {
      mockFetch({ ok: false, status: 403 })
      const client = new RqliteClient({ host: "localhost:4001" })

      const result = await client.get("/status")

      expect(isErr(result)).toBe(true)
      if (!result.ok) {
        expect(AuthenticationError.isError(result.error)).toBe(true)
        expect(result.error.message).toBe("forbidden")
      }
    })
  })

  describe("authProvider", () => {
    function basic(username: string, password: string): string {
      return `Basic ${btoa(`${username}:${password}`)}`
    }

    function authOf(mock: ReturnType<typeof vi.fn>, call: number): string | undefined {
      const headers = mock.mock.calls[call]?.[1]?.headers as Record<string, string> | undefined
      return headers?.Authorization
    }

    it("resolves credentials from the provider", async () => {
      const fetchMock = mockFetch({ ok: true, status: 200 })
      const client = new RqliteClient({
        host: "localhost:4001",
        authProvider: () => ({ username: "admin", password: "secret" }),
        clusterDiscovery: false
      })

      await client.get("/status")

      expect(authOf(fetchMock, 0)).toBe(basic("admin", "secret"))
    })

    it("awaits an async provider", async () => {
      const fetchMock = mockFetch({ ok: true, status: 200 })
      const client = new RqliteClient({
        host: "localhost:4001",
        authProvider: async () => Promise.resolve({ username: "async", password: "pw" }),
        clusterDiscovery: false
      })

      await client.get("/status")

      expect(authOf(fetchMock, 0)).toBe(basic("async", "pw"))
    })

    it("takes precedence over static auth", async () => {
      const fetchMock = mockFetch({ ok: true, status: 200 })
      const client = new RqliteClient({
        host: "localhost:4001",
        auth: { username: "static", password: "old" },
        authProvider: () => ({ username: "rotated", password: "new" }),
        clusterDiscovery: false
      })

      await client.get("/status")

      expect(authOf(fetchMock, 0)).toBe(basic("rotated", "new"))
    })

    it("caches the resolved credential across requests", async () => {
      mockFetch({ ok: true, status: 200 })
      const provider = vi.fn().mockReturnValue({ username: "admin", password: "secret" })
      const client = new RqliteClient({
        host: "localhost:4001",
        authProvider: provider,
        clusterDiscovery: false
      })

      await client.get("/status")
      await client.get("/status")
      await client.get("/status")

      expect(provider).toHaveBeenCalledTimes(1)
    })

    it("re-resolves and retries once on 401", async () => {
      const fetchMock = mockFetchSequence([
        { ok: false, status: 401 },
        { ok: true, status: 200, data: { store: {} } }
      ])
      const provider = vi
        .fn()
        .mockReturnValueOnce({ username: "admin", password: "old" })
        .mockReturnValueOnce({ username: "admin", password: "new" })
      const client = new RqliteClient({
        host: "localhost:4001",
        authProvider: provider,
        clusterDiscovery: false
      })

      const result = await client.get("/status")

      expect(isOk(result)).toBe(true)
      expect(provider).toHaveBeenCalledTimes(2)
      expect(authOf(fetchMock, 0)).toBe(basic("admin", "old"))
      expect(authOf(fetchMock, 1)).toBe(basic("admin", "new"))
    })

    it("retries at most once when the fresh credential is also rejected", async () => {
      const fetchMock = mockFetchSequence([
        { ok: false, status: 401 },
        { ok: false, status: 401 }
      ])
      const client = new RqliteClient({
        host: "localhost:4001",
        authProvider: () => ({ username: "admin", password: "stale" }),
        clusterDiscovery: false
      })

      const result = await client.get("/status")

      expect(isErr(result)).toBe(true)
      if (!result.ok) {
        expect(AuthenticationError.isError(result.error)).toBe(true)
        expect(result.error.message).toBe("unauthorized")
      }
      expect(fetchMock).toHaveBeenCalledTimes(2)
    })

    it("does not retry a 403", async () => {
      const fetchMock = mockFetch({ ok: false, status: 403 })
      const provider = vi.fn().mockReturnValue({ username: "admin", password: "secret" })
      const client = new RqliteClient({
        host: "localhost:4001",
        authProvider: provider,
        clusterDiscovery: false
      })

      const result = await client.get("/status")

      expect(isErr(result)).toBe(true)
      expect(fetchMock).toHaveBeenCalledTimes(1)
      expect(provider).toHaveBeenCalledTimes(1)
    })

    it("collapses concurrent refreshes into a single provider call", async () => {
      mockFetchSequence([
        { ok: false, status: 401 },
        { ok: false, status: 401 },
        { ok: true, status: 200, data: { store: {} } },
        { ok: true, status: 200, data: { store: {} } }
      ])
      const provider = vi.fn().mockResolvedValue({ username: "admin", password: "secret" })
      const client = new RqliteClient({
        host: "localhost:4001",
        authProvider: provider,
        clusterDiscovery: false
      })

      await Promise.all([client.get("/status"), client.get("/status")])

      // One initial resolve plus one shared refresh, not one refresh per rejected request.
      expect(provider).toHaveBeenCalledTimes(2)
    })

    it("does not invoke the provider when only static auth is configured", async () => {
      const fetchMock = mockFetch({ ok: true, status: 200 })
      const client = new RqliteClient({
        host: "localhost:4001",
        auth: { username: "admin", password: "secret" },
        clusterDiscovery: false
      })

      await client.get("/status")

      expect(authOf(fetchMock, 0)).toBe(basic("admin", "secret"))
    })

    it("re-resolves and retries once on 401 from a text endpoint", async () => {
      const fetchMock = mockFetchSequence([
        { ok: false, status: 401 },
        { ok: true, status: 200, text: "[+]node ok\n[Leader]" }
      ])
      const provider = vi
        .fn()
        .mockReturnValueOnce({ username: "admin", password: "old" })
        .mockReturnValueOnce({ username: "admin", password: "new" })
      const client = new RqliteClient({
        host: "localhost:4001",
        authProvider: provider,
        clusterDiscovery: false
      })

      const result = await client.ready()

      expect(isOk(result)).toBe(true)
      if (result.ok) {
        expect(result.value.ready).toBe(true)
        expect(result.value.isLeader).toBe(true)
      }
      expect(authOf(fetchMock, 1)).toBe(basic("admin", "new"))
    })

    it("returns AuthenticationError from a text endpoint when the refresh does not help", async () => {
      mockFetchSequence([
        { ok: false, status: 401 },
        { ok: false, status: 401 }
      ])
      const client = new RqliteClient({
        host: "localhost:4001",
        authProvider: () => ({ username: "admin", password: "stale" }),
        clusterDiscovery: false
      })

      const result = await client.ready()

      expect(isErr(result)).toBe(true)
      if (!result.ok) {
        expect(result.error.message).toBe("unauthorized")
      }
    })

    it("sends the provider credential on background peer discovery", async () => {
      const fetchMock = mockFetch({ ok: true, status: 200, data: { nodes: [] } })
      const client = new RqliteClient({
        host: "localhost:4001",
        authProvider: () => ({ username: "admin", password: "secret" }),
        clusterDiscovery: true
      })

      await client.get("/status")
      await vi.advanceTimersByTimeAsync(0)

      const discovery = fetchMock.mock.calls.find(([url]) => String(url).includes("/nodes"))
      const headers = discovery?.[1]?.headers as Record<string, string> | undefined
      expect(headers?.Authorization).toBe(basic("admin", "secret"))
    })
  })

  describe("get", () => {
    it("sends a GET request and parses JSON response", async () => {
      const data = { store: { raft: {} } }
      mockFetch({ ok: true, status: 200, data })
      const client = new RqliteClient({ host: "localhost:4001" })

      const result = await client.get("/status")

      expect(isOk(result)).toBe(true)
      if (result.ok) {
        expect(result.value).toEqual(data)
      }
    })

    it("appends query parameters", async () => {
      const fetchMock = mockFetch({ ok: true, status: 200 })
      const client = new RqliteClient({ host: "localhost:4001" })

      await client.get("/status", { ver: "2" })

      const url = fetchMock.mock.calls[0]?.[0] as string
      expect(url).toContain("ver=2")
    })
  })

  describe("post", () => {
    it("sends a POST request with JSON body", async () => {
      const fetchMock = mockFetch({ ok: true, status: 200 })
      const client = new RqliteClient({ host: "localhost:4001" })
      const body = [["INSERT INTO foo VALUES(?)", 1]]

      await client.post("/db/execute", body)

      const opts = fetchMock.mock.calls[0]?.[1]
      expect(opts?.method).toBe("POST")
      expect(opts?.headers?.["Content-Type"]).toBe("application/json")
      expect(opts?.body).toBe(JSON.stringify(body))
    })

    it("parses JSON response", async () => {
      const responseData = { results: [{ last_insert_id: 1, rows_affected: 1 }] }
      mockFetch({ ok: true, status: 200, data: responseData })
      const client = new RqliteClient({ host: "localhost:4001" })

      const result = await client.post("/db/execute", [])

      expect(isOk(result)).toBe(true)
      if (result.ok) {
        expect(result.value).toEqual(responseData)
      }
    })
  })

  describe("error handling", () => {
    it("returns ConnectionError on HTTP error", async () => {
      mockFetch({ ok: false, status: 500, text: "internal server error" })
      const client = new RqliteClient({ host: "localhost:4001" })

      const result = await client.get("/status")

      expect(isErr(result)).toBe(true)
      if (!result.ok) {
        expect(ConnectionError.isError(result.error)).toBe(true)
        expect(result.error.message).toContain("500")
      }
    })

    it("returns ConnectionError on network error", async () => {
      vi.stubGlobal("fetch", vi.fn().mockRejectedValue(new TypeError("fetch failed")))
      const client = new RqliteClient({ host: "localhost:4001", maxRetries: 0 })

      const result = await client.get("/status")

      expect(isErr(result)).toBe(true)
      if (!result.ok) {
        expect(ConnectionError.isError(result.error)).toBe(true)
        expect(result.error.message).toBe("network error")
      }
    })

    it("returns ConnectionError on timeout", async () => {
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
      const client = new RqliteClient({ host: "localhost:4001", timeoutMs: 100, maxRetries: 0 })

      const resultPromise = client.get("/status")
      await vi.advanceTimersByTimeAsync(150)
      const result = await resultPromise

      expect(isErr(result)).toBe(true)
      if (!result.ok) {
        expect(ConnectionError.isError(result.error)).toBe(true)
        expect(result.error.message).toBe("request timed out")
      }
    })

    it("returns ConnectionError on invalid JSON response", async () => {
      const fetchMock = vi.fn().mockResolvedValue({
        ok: true,
        status: 200,
        json: vi.fn().mockRejectedValue(new SyntaxError("Unexpected token")),
        text: vi.fn().mockResolvedValue("not json")
      })
      vi.stubGlobal("fetch", fetchMock)
      const client = new RqliteClient({ host: "localhost:4001" })

      const result = await client.get("/status")

      expect(isErr(result)).toBe(true)
      if (!result.ok) {
        expect(ConnectionError.isError(result.error)).toBe(true)
        expect(result.error.message).toBe("failed to parse response as JSON")
      }
    })
  })

  describe("timeout", () => {
    it("uses default timeout of 10 seconds", () => {
      const fetchMock = mockFetch({ ok: true, status: 200 })
      const client = new RqliteClient({ host: "localhost:4001" })

      void client.get("/status")

      expect(fetchMock).toHaveBeenCalledWith(
        expect.any(String),
        expect.objectContaining({ signal: expect.any(AbortSignal) })
      )
    })

    it("uses configured timeout", async () => {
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

      const resultPromise = client.get("/status")
      await vi.advanceTimersByTimeAsync(60)
      const result = await resultPromise

      expect(isErr(result)).toBe(true)
      if (!result.ok) {
        expect(result.error.message).toBe("request timed out")
      }
    })
  })
})

describe("createRqliteClient", () => {
  it("returns an RqliteClient instance", () => {
    const client = createRqliteClient({ host: "localhost:4001" })
    expect(client).toBeInstanceOf(RqliteClient)
  })
})

describe("unexpected fetch errors", () => {
  beforeEach(() => {
    vi.useFakeTimers()
  })

  afterEach(() => {
    vi.restoreAllMocks()
    vi.useRealTimers()
  })

  it("maps non-TypeError non-AbortError to ConnectionError", async () => {
    vi.stubGlobal("fetch", vi.fn().mockRejectedValue(new Error("some unknown error")))
    const client = new RqliteClient({ host: "localhost:4001", maxRetries: 0 })

    const result = await client.get("/status")

    expect(isErr(result)).toBe(true)
    if (!result.ok) {
      expect(ConnectionError.isError(result.error)).toBe(true)
      expect(result.error.message).toBe("unexpected fetch error")
    }
  })

  it("maps non-Error value to ConnectionError without cause", async () => {
    vi.stubGlobal("fetch", vi.fn().mockRejectedValue("string error"))
    const client = new RqliteClient({ host: "localhost:4001", maxRetries: 0 })

    const result = await client.get("/status")

    expect(isErr(result)).toBe(true)
    if (!result.ok) {
      expect(ConnectionError.isError(result.error)).toBe(true)
      expect(result.error.message).toBe("unexpected fetch error")
    }
  })
})
