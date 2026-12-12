import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

import { RqliteClient } from "../../client"
import { ConfigError, ConnectionError } from "../../errors"
import { isErr, isOk } from "../../result"
import type { RqliteConfig } from "../../types"

// =============================================================================
// Helpers
// =============================================================================

type MockResponseInit = {
  ok: boolean
  status: number
  data?: unknown
  text?: string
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
  const text = vi.fn().mockResolvedValue(response.text ?? "")
  return {
    ok: response.ok,
    status: response.status,
    json,
    text,
    headers: new Headers(response.headers)
  }
}

function mockFetch(response: MockResponseInit): ReturnType<typeof vi.fn> {
  const fetchMock = vi.fn().mockResolvedValue(createMockResponse(response))
  vi.stubGlobal("fetch", fetchMock)
  return fetchMock
}

function createClient(
  options?: Partial<ConstructorParameters<typeof RqliteClient>[0]>
): RqliteClient {
  return new RqliteClient({
    host: "localhost:4001",
    clusterDiscovery: false,
    redirectHosts: ["leader"],
    ...options
  })
}

// =============================================================================
// Tests
// =============================================================================

describe("client hardening", () => {
  beforeEach(() => {
    vi.useFakeTimers()
  })

  afterEach(() => {
    vi.restoreAllMocks()
    vi.useRealTimers()
  })

  // ===========================================================================
  // AbortSignal support
  // ===========================================================================

  describe("user-supplied AbortSignal", () => {
    it("aborts request when caller signal is triggered", async () => {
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
      const client = createClient({ maxRetries: 0 })
      const controller = new AbortController()

      const resultPromise = client.execute("INSERT INTO foo VALUES(1)", undefined, {
        signal: controller.signal
      })

      // Abort after a short delay
      await vi.advanceTimersByTimeAsync(10)
      controller.abort()
      await vi.advanceTimersByTimeAsync(10)

      const result = await resultPromise

      expect(isErr(result)).toBe(true)
      if (!result.ok) {
        expect(ConnectionError.isError(result.error)).toBe(true)
        expect(result.error.message).toBe("request aborted")
      }
    })

    it("aborts query when caller signal is triggered", async () => {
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
      const client = createClient({ maxRetries: 0 })
      const controller = new AbortController()

      const resultPromise = client.query("SELECT * FROM foo", undefined, {
        signal: controller.signal
      })

      await vi.advanceTimersByTimeAsync(10)
      controller.abort()
      await vi.advanceTimersByTimeAsync(10)

      const result = await resultPromise

      expect(isErr(result)).toBe(true)
      if (!result.ok) {
        expect(ConnectionError.isError(result.error)).toBe(true)
      }
    })

    it("fails immediately when signal is already aborted", async () => {
      vi.stubGlobal(
        "fetch",
        vi.fn().mockImplementation(async (_url: string, init: RequestInit) => {
          return new Promise((_resolve, reject) => {
            if (init.signal?.aborted === true) {
              reject(new DOMException("signal is aborted", "AbortError"))
              return
            }
            init.signal?.addEventListener("abort", () => {
              reject(new DOMException("signal is aborted", "AbortError"))
            })
          })
        })
      )
      const client = createClient({ maxRetries: 0 })
      const controller = new AbortController()
      controller.abort() // Already aborted

      const resultPromise = client.execute("INSERT INTO foo VALUES(1)", undefined, {
        signal: controller.signal
      })
      await vi.advanceTimersByTimeAsync(10)
      const result = await resultPromise

      expect(isErr(result)).toBe(true)
      if (!result.ok) {
        expect(ConnectionError.isError(result.error)).toBe(true)
      }
    })

    it("threads signal through requestBatch", async () => {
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
      const client = createClient({ maxRetries: 0 })
      const controller = new AbortController()

      const resultPromise = client.requestBatch(
        [["INSERT INTO foo VALUES(1)"], ["SELECT * FROM foo"]],
        { signal: controller.signal }
      )

      await vi.advanceTimersByTimeAsync(10)
      controller.abort()
      await vi.advanceTimersByTimeAsync(10)

      const result = await resultPromise

      expect(isErr(result)).toBe(true)
    })

    it("threads signal through ready()", async () => {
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
      const client = createClient({ maxRetries: 0 })
      const controller = new AbortController()

      const resultPromise = client.ready({ signal: controller.signal })

      await vi.advanceTimersByTimeAsync(10)
      controller.abort()
      await vi.advanceTimersByTimeAsync(10)

      const result = await resultPromise

      expect(isErr(result)).toBe(true)
    })
  })

  // ===========================================================================
  // Redirect URL validation
  // ===========================================================================

  describe("redirect URL validation", () => {
    it("rejects redirect to non-HTTP URL", async () => {
      const fetchMock = vi.fn().mockResolvedValue(
        createMockResponse({
          ok: false,
          status: 301,
          headers: { Location: "file:///etc/passwd" }
        })
      )
      vi.stubGlobal("fetch", fetchMock)
      const client = createClient()

      const result = await client.execute("INSERT INTO foo VALUES(1)")

      expect(isErr(result)).toBe(true)
      if (!result.ok) {
        expect(ConnectionError.isError(result.error)).toBe(true)
        expect(result.error.message).toBe("redirect to disallowed URL")
      }
      // Should not follow the redirect
      expect(fetchMock).toHaveBeenCalledTimes(1)
    })

    it("rejects redirect to javascript: URL", async () => {
      const fetchMock = vi.fn().mockResolvedValue(
        createMockResponse({
          ok: false,
          status: 301,
          headers: { Location: "javascript:alert(1)" }
        })
      )
      vi.stubGlobal("fetch", fetchMock)
      const client = createClient()

      const result = await client.execute("INSERT INTO foo VALUES(1)")

      expect(isErr(result)).toBe(true)
      if (!result.ok) {
        expect(result.error.message).toBe("redirect to disallowed URL")
      }
    })

    it("rejects redirect to FTP URL", async () => {
      const fetchMock = vi.fn().mockResolvedValue(
        createMockResponse({
          ok: false,
          status: 307,
          headers: { Location: "ftp://evil.example.com/data" }
        })
      )
      vi.stubGlobal("fetch", fetchMock)
      const client = createClient()

      const result = await client.execute("INSERT INTO foo VALUES(1)")

      expect(isErr(result)).toBe(true)
      if (!result.ok) {
        expect(result.error.message).toBe("redirect to disallowed URL")
      }
    })

    it("allows redirect to HTTP URL for non-TLS client", async () => {
      const fetchMock = vi
        .fn()
        .mockResolvedValueOnce(
          createMockResponse({
            ok: false,
            status: 301,
            headers: { Location: "http://leader:4001/db/execute" }
          })
        )
        .mockResolvedValueOnce(
          createMockResponse({
            ok: true,
            status: 200,
            data: { results: [{ rows_affected: 1, time: 0.001 }] }
          })
        )
      vi.stubGlobal("fetch", fetchMock)
      const client = createClient()

      const resultPromise = client.execute("INSERT INTO foo VALUES(1)")
      await vi.advanceTimersByTimeAsync(200)
      const result = await resultPromise

      expect(isOk(result)).toBe(true)
      expect(fetchMock).toHaveBeenCalledTimes(2)
    })

    it("allows redirect to HTTPS URL for non-TLS client", async () => {
      const fetchMock = vi
        .fn()
        .mockResolvedValueOnce(
          createMockResponse({
            ok: false,
            status: 301,
            headers: { Location: "https://leader:4001/db/execute" }
          })
        )
        .mockResolvedValueOnce(
          createMockResponse({
            ok: true,
            status: 200,
            data: { results: [{ rows_affected: 1, time: 0.001 }] }
          })
        )
      vi.stubGlobal("fetch", fetchMock)
      const client = createClient()

      const resultPromise = client.execute("INSERT INTO foo VALUES(1)")
      await vi.advanceTimersByTimeAsync(200)
      const result = await resultPromise

      expect(isOk(result)).toBe(true)
    })

    it("rejects redirect to HTTP URL for TLS client", async () => {
      const fetchMock = vi.fn().mockResolvedValue(
        createMockResponse({
          ok: false,
          status: 301,
          headers: { Location: "http://leader:4001/db/execute" }
        })
      )
      vi.stubGlobal("fetch", fetchMock)
      const client = createClient({ tls: true })

      const result = await client.execute("INSERT INTO foo VALUES(1)")

      expect(isErr(result)).toBe(true)
      if (!result.ok) {
        expect(result.error.message).toBe("redirect to disallowed URL")
      }
    })

    it("allows redirect to HTTPS URL for TLS client", async () => {
      const fetchMock = vi
        .fn()
        .mockResolvedValueOnce(
          createMockResponse({
            ok: false,
            status: 301,
            headers: { Location: "https://leader:4001/db/execute" }
          })
        )
        .mockResolvedValueOnce(
          createMockResponse({
            ok: true,
            status: 200,
            data: { results: [{ rows_affected: 1, time: 0.001 }] }
          })
        )
      vi.stubGlobal("fetch", fetchMock)
      const client = createClient({ tls: true })

      const resultPromise = client.execute("INSERT INTO foo VALUES(1)")
      await vi.advanceTimersByTimeAsync(200)
      const result = await resultPromise

      expect(isOk(result)).toBe(true)
    })

    it("rejects redirect with invalid URL", async () => {
      const fetchMock = vi.fn().mockResolvedValue(
        createMockResponse({
          ok: false,
          status: 301,
          headers: { Location: "not-a-valid-url" }
        })
      )
      vi.stubGlobal("fetch", fetchMock)
      const client = createClient()

      const result = await client.execute("INSERT INTO foo VALUES(1)")

      expect(isErr(result)).toBe(true)
      if (!result.ok) {
        expect(result.error.message).toBe("redirect to disallowed URL")
      }
    })
  })

  // ===========================================================================
  // UTF-8 basic auth
  // ===========================================================================

  describe("UTF-8 basic auth", () => {
    it("handles ASCII credentials", async () => {
      const fetchMock = mockFetch({ ok: true, status: 200 })
      const client = createClient({
        auth: { username: "admin", password: "secret" }
      })

      await client.get("/status")

      const headers = fetchMock.mock.calls[0]?.[1]?.headers as Record<string, string>
      // Standard base64 encoding of "admin:secret"
      expect(headers.Authorization).toBe(`Basic ${btoa("admin:secret")}`)
    })

    it("handles non-ASCII credentials without throwing", async () => {
      const fetchMock = mockFetch({ ok: true, status: 200 })
      const client = createClient({
        auth: { username: "admin", password: "contraseña" }
      })

      await client.get("/status")

      const headers = fetchMock.mock.calls[0]?.[1]?.headers as Record<string, string>
      expect(headers.Authorization).toMatch(/^Basic /)
      // Should not throw (btoa would throw on raw non-ASCII)
    })

    it("handles emoji credentials without throwing", async () => {
      const fetchMock = mockFetch({ ok: true, status: 200 })
      const client = createClient({
        auth: { username: "user", password: "🔐pass" }
      })

      await client.get("/status")

      const headers = fetchMock.mock.calls[0]?.[1]?.headers as Record<string, string>
      expect(headers.Authorization).toMatch(/^Basic /)
    })

    it("encodes non-ASCII using UTF-8 bytes", async () => {
      const fetchMock = mockFetch({ ok: true, status: 200 })
      const client = createClient({
        auth: { username: "admin", password: "pässwörd" }
      })

      await client.get("/status")

      const headers = fetchMock.mock.calls[0]?.[1]?.headers as Record<string, string>
      const encoded = headers.Authorization.replace("Basic ", "")
      // Decode the base64 to verify the UTF-8 bytes were encoded
      const decoded = atob(encoded)
      // Re-construct the original string from UTF-8 bytes
      const bytes = new Uint8Array(decoded.length)
      for (let i = 0; i < decoded.length; i++) {
        bytes[i] = decoded.charCodeAt(i)
      }
      const original = new TextDecoder().decode(bytes)
      expect(original).toBe("admin:pässwörd")
    })
  })

  // ===========================================================================
  // requestText retry/redirect
  // ===========================================================================

  describe("requestText retry and redirect", () => {
    it("retries ready() on transient network failure", async () => {
      const fetchMock = vi
        .fn()
        .mockRejectedValueOnce(new TypeError("fetch failed"))
        .mockResolvedValueOnce(
          createMockResponse({
            ok: true,
            status: 200,
            text: "[Leader]"
          })
        )
      vi.stubGlobal("fetch", fetchMock)
      const client = createClient()

      const resultPromise = client.ready()
      await vi.advanceTimersByTimeAsync(500)
      const result = await resultPromise

      expect(isOk(result)).toBe(true)
      if (result.ok) {
        expect(result.value.ready).toBe(true)
        expect(result.value.isLeader).toBe(true)
      }
      expect(fetchMock).toHaveBeenCalledTimes(2)
    })

    it("follows redirect on ready() endpoint", async () => {
      const fetchMock = vi
        .fn()
        .mockResolvedValueOnce(
          createMockResponse({
            ok: false,
            status: 301,
            headers: { Location: "http://leader:4001/readyz" }
          })
        )
        .mockResolvedValueOnce(
          createMockResponse({
            ok: true,
            status: 200,
            text: "[Leader]"
          })
        )
      vi.stubGlobal("fetch", fetchMock)
      const client = createClient()

      const resultPromise = client.ready()
      await vi.advanceTimersByTimeAsync(200)
      const result = await resultPromise

      expect(isOk(result)).toBe(true)
      expect(fetchMock).toHaveBeenCalledTimes(2)
      const secondUrl = fetchMock.mock.calls[1]?.[0] as string
      expect(secondUrl).toContain("leader:4001")
    })

    it("returns last error after all retries exhausted on ready()", async () => {
      const fetchMock = vi.fn().mockRejectedValue(new TypeError("fetch failed"))
      vi.stubGlobal("fetch", fetchMock)
      const client = createClient({ maxRetries: 1 })

      const resultPromise = client.ready()
      await vi.advanceTimersByTimeAsync(5000)
      const result = await resultPromise

      expect(isErr(result)).toBe(true)
      if (!result.ok) {
        expect(ConnectionError.isError(result.error)).toBe(true)
        expect(result.error.message).toBe("network error")
      }
      // 1 initial + 1 retry = 2 total
      expect(fetchMock).toHaveBeenCalledTimes(2)
    })

    it("validates redirect URLs on requestText path", async () => {
      const fetchMock = vi.fn().mockResolvedValue(
        createMockResponse({
          ok: false,
          status: 301,
          headers: { Location: "file:///etc/passwd" }
        })
      )
      vi.stubGlobal("fetch", fetchMock)
      const client = createClient()

      const result = await client.ready()

      expect(isErr(result)).toBe(true)
      if (!result.ok) {
        expect(result.error.message).toBe("redirect to disallowed URL")
      }
    })
  })

  // ===========================================================================
  // Client destroy / lifecycle
  // ===========================================================================

  describe("client destroy", () => {
    it("reports destroyed state", () => {
      const client = createClient()
      expect(client.destroyed).toBe(false)
      client.destroy()
      expect(client.destroyed).toBe(true)
    })

    it("returns error on request after destroy", async () => {
      mockFetch({ ok: true, status: 200 })
      const client = createClient()
      client.destroy()

      const result = await client.execute("INSERT INTO foo VALUES(1)")

      expect(isErr(result)).toBe(true)
      if (!result.ok) {
        expect(ConnectionError.isError(result.error)).toBe(true)
        expect(result.error.message).toBe("client is destroyed")
      }
    })

    it("returns error on query after destroy", async () => {
      mockFetch({ ok: true, status: 200 })
      const client = createClient()
      client.destroy()

      const result = await client.query("SELECT * FROM foo")

      expect(isErr(result)).toBe(true)
      if (!result.ok) {
        expect(result.error.message).toBe("client is destroyed")
      }
    })

    it("returns error on ready() after destroy", async () => {
      mockFetch({ ok: true, status: 200, text: "[Leader]" })
      const client = createClient()
      client.destroy()

      const result = await client.ready()

      expect(isErr(result)).toBe(true)
      if (!result.ok) {
        expect(result.error.message).toBe("client is destroyed")
      }
    })

    it("aborts in-flight request on destroy", async () => {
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
      const client = createClient({ maxRetries: 0 })

      const resultPromise = client.execute("INSERT INTO foo VALUES(1)")

      await vi.advanceTimersByTimeAsync(10)
      client.destroy()
      await vi.advanceTimersByTimeAsync(10)

      const result = await resultPromise

      expect(isErr(result)).toBe(true)
      if (!result.ok) {
        expect(ConnectionError.isError(result.error)).toBe(true)
      }
    })

    it("does not make network call after destroy", async () => {
      const fetchMock = mockFetch({ ok: true, status: 200 })
      const client = createClient()
      client.destroy()

      await client.get("/status")

      expect(fetchMock).not.toHaveBeenCalled()
    })
  })

  // ===========================================================================
  // Failure modes with retries on
  // ===========================================================================

  describe("failure modes with default retries", () => {
    /** A fetch that never settles until its signal aborts, counting each attempt. */
    function hangingFetch(): ReturnType<typeof vi.fn> {
      const fetchMock = vi.fn().mockImplementation(async (_url: string, init: RequestInit) => {
        return new Promise((_resolve, reject) => {
          init.signal?.addEventListener("abort", () => {
            reject(new DOMException("signal is aborted", "AbortError"))
          })
        })
      })
      vi.stubGlobal("fetch", fetchMock)
      return fetchMock
    }

    it("stops a read on caller abort after one attempt", async () => {
      const fetchMock = hangingFetch()
      const client = createClient()
      const controller = new AbortController()

      const resultPromise = client.query("SELECT 1", undefined, { signal: controller.signal })
      await vi.advanceTimersByTimeAsync(10)
      controller.abort()
      await vi.advanceTimersByTimeAsync(60_000)
      const result = await resultPromise

      expect(fetchMock).toHaveBeenCalledTimes(1)
      expect(isErr(result)).toBe(true)
      if (!result.ok) {
        expect(ConnectionError.isError(result.error)).toBe(true)
        expect(result.error.message).toBe("request aborted")
        expect((result.error as ConnectionError).reason).toBe("aborted")
      }
    })

    it("stops a read on destroy after one attempt", async () => {
      const fetchMock = hangingFetch()
      const client = createClient()

      const resultPromise = client.query("SELECT 1")
      await vi.advanceTimersByTimeAsync(10)
      client.destroy()
      await vi.advanceTimersByTimeAsync(60_000)
      const result = await resultPromise

      expect(fetchMock).toHaveBeenCalledTimes(1)
      expect(isErr(result)).toBe(true)
      if (!result.ok) {
        expect(ConnectionError.isError(result.error)).toBe(true)
        expect(result.error.message).toBe("client is destroyed")
        expect((result.error as ConnectionError).reason).toBe("destroyed")
      }
    })

    it("retries a timed-out read until retries run out", async () => {
      const fetchMock = hangingFetch()
      const client = createClient({ timeoutMs: 1_000 })

      const resultPromise = client.query("SELECT 1")
      await vi.advanceTimersByTimeAsync(60_000)
      const result = await resultPromise

      expect(fetchMock).toHaveBeenCalledTimes(4)
      expect(isErr(result)).toBe(true)
      if (!result.ok) {
        expect(ConnectionError.isError(result.error)).toBe(true)
        expect(result.error.message).toBe("request timed out")
        expect((result.error as ConnectionError).reason).toBe("timeout")
      }
    })

    it("never resends a timed-out write", async () => {
      const fetchMock = hangingFetch()
      const client = createClient({ timeoutMs: 1_000 })

      const resultPromise = client.execute("INSERT INTO foo VALUES(1)")
      await vi.advanceTimersByTimeAsync(60_000)
      const result = await resultPromise

      expect(fetchMock).toHaveBeenCalledTimes(1)
      expect(isErr(result)).toBe(true)
      if (!result.ok) {
        expect(ConnectionError.isError(result.error)).toBe(true)
        expect(result.error.message).toBe("request timed out")
        expect((result.error as ConnectionError).reason).toBe("timeout")
      }
    })

    it("stops retrying a timed-out read when the caller aborts during backoff", async () => {
      const fetchMock = hangingFetch()
      const client = createClient({ timeoutMs: 1_000, retryBaseDelayMs: 5_000 })
      const controller = new AbortController()

      const resultPromise = client.query("SELECT 1", undefined, { signal: controller.signal })
      await vi.advanceTimersByTimeAsync(1_100)
      controller.abort()
      await vi.advanceTimersByTimeAsync(60_000)
      const result = await resultPromise

      expect(fetchMock).toHaveBeenCalledTimes(1)
      expect(isErr(result)).toBe(true)
      if (!result.ok) {
        expect(ConnectionError.isError(result.error)).toBe(true)
        expect(result.error.message).toBe("request aborted")
        expect((result.error as ConnectionError).reason).toBe("aborted")
      }
    })
  })
})

// =============================================================================
// Leader redirect pinning (qualithm/pm#5327)
// =============================================================================

const ROWS = '{"results":[{"columns":["x"],"types":["integer"],"values":[[1]]}]}'

/** A `/nodes` body listing each address as a reachable node. */
function nodesBody(...addrs: string[]): string {
  return JSON.stringify(
    Object.fromEntries(
      addrs.map((addr, i) => [String(i), { id: String(i), api_addr: addr, reachable: true }])
    )
  )
}

/**
 * A fetch where each origin answers from a handler: `/nodes` from `nodes`, everything else from
 * `route`, and an unlisted origin with rows.
 */
function routedFetch(
  route: (url: URL) => Response | undefined,
  nodes: (url: URL) => Response = () => new Response(nodesBody())
): ReturnType<typeof vi.fn> {
  const fetchMock = vi.fn(async (input: string) => {
    const url = new URL(input)
    if (url.pathname === "/nodes") {
      return Promise.resolve(nodes(url))
    }
    return Promise.resolve(route(url) ?? new Response(ROWS))
  })
  vi.stubGlobal("fetch", fetchMock)
  return fetchMock
}

function redirectTo(location: string): Response {
  return new Response(null, { status: 301, headers: { Location: location } })
}

function callsTo(fetchMock: ReturnType<typeof vi.fn>, host: string): string[] {
  return fetchMock.mock.calls
    .map((call) => String(call[0]))
    .filter((url) => new URL(url).host === host)
}

function nodesCallsOf(fetchMock: ReturnType<typeof vi.fn>): string[] {
  return fetchMock.mock.calls
    .map((call) => String(call[0]))
    .filter((url) => new URL(url).pathname === "/nodes")
}

function authOf(fetchMock: ReturnType<typeof vi.fn>, host: string): unknown {
  const call = fetchMock.mock.calls.find((c) => new URL(String(c[0])).host === host)
  return (call?.[1] as { headers: Record<string, string> } | undefined)?.headers.Authorization
}

async function settled(client: RqliteClient): Promise<void> {
  await vi.waitFor(() => {
    expect((client as unknown as { discoveryRun: unknown }).discoveryRun).toBeUndefined()
  })
}

const AUTH = { username: "u", password: "p" }

describe("leader redirect pinning", () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["Date"] })
    vi.setSystemTime(10_000)
  })

  afterEach(() => {
    vi.useRealTimers()
    vi.unstubAllGlobals()
  })

  it.each([true, false])(
    "refuses a redirect to a host outside the peer set and sends it nothing (discovery %s)",
    async (clusterDiscovery) => {
      const fetchMock = routedFetch(
        (url) =>
          url.port === "4001" ? redirectTo("http://evil.example:4001/db/query") : undefined,
        () => new Response(nodesBody("http://localhost:4001", "http://localhost:4002"))
      )
      const client = new RqliteClient({ host: "localhost:4001", auth: AUTH, clusterDiscovery })

      const result = await client.query("SELECT secret FROM t WHERE id = ?", [1])

      expect(result.ok).toBe(false)
      if (!result.ok) {
        expect(ConnectionError.isError(result.error)).toBe(true)
        expect(result.error.message).toBe("redirect to unknown host")
      }
      expect(callsTo(fetchMock, "evil.example:4001")).toEqual([])
      expect(nodesCallsOf(fetchMock)).toEqual(
        clusterDiscovery ? ["http://localhost:4001/nodes"] : []
      )
    }
  )

  it("follows a redirect to a seed peer and sends it the credentials", async () => {
    const fetchMock = routedFetch((url) =>
      url.port === "4001" ? redirectTo("http://localhost:4002/db/query") : undefined
    )
    const client = new RqliteClient({
      host: "localhost:4001",
      hosts: ["localhost:4002"],
      auth: AUTH,
      clusterDiscovery: false
    })

    expect((await client.query("SELECT 1")).ok).toBe(true)
    expect(callsTo(fetchMock, "localhost:4002")).toHaveLength(1)
    expect(authOf(fetchMock, "localhost:4002")).toBe(`Basic ${btoa("u:p")}`)
  })

  it("follows a redirect to a leader the configured host lists in /nodes", async () => {
    const fetchMock = routedFetch(
      (url) => (url.port === "4001" ? redirectTo("http://localhost:4003/db/query") : undefined),
      () => new Response(nodesBody("http://localhost:4001", "http://localhost:4003"))
    )
    const client = new RqliteClient({ host: "localhost:4001", auth: AUTH })

    expect((await client.query("SELECT 1")).ok).toBe(true)
    expect(nodesCallsOf(fetchMock)).toEqual(["http://localhost:4001/nodes"])
    expect(callsTo(fetchMock, "localhost:4003")).toEqual(["http://localhost:4003/db/query"])
  })

  it("follows a redirect to a discovered node that peerFilter left out of failover", async () => {
    routedFetch(
      (url) => (url.port === "4001" ? redirectTo("http://remote:4002/db/query") : undefined),
      () => new Response(nodesBody("http://localhost:4001", "http://remote:4002"))
    )
    const client = new RqliteClient({
      host: "localhost:4001",
      peerFilter: (peers) => peers.filter((p) => p.includes("localhost"))
    })

    expect((await client.query("SELECT 1")).ok).toBe(true)
    await settled(client)
    expect((client as unknown as { peers: string[] }).peers).toEqual(["http://localhost:4001"])
  })

  it("runs discovery against the configured host after following a redirect", async () => {
    const fetchMock = routedFetch(
      (url) => (url.port === "4001" ? redirectTo("http://localhost:4002/db/query") : undefined),
      () => new Response(nodesBody("http://localhost:4001", "http://localhost:4002"))
    )
    const client = new RqliteClient({ host: "localhost:4001", hosts: ["localhost:4002"] })

    expect((await client.query("SELECT 1")).ok).toBe(true)
    await vi.waitFor(() => {
      expect(nodesCallsOf(fetchMock)).toHaveLength(1)
    })
    await settled(client)
    expect(nodesCallsOf(fetchMock)).toEqual(["http://localhost:4001/nodes"])
  })

  it("waits for a running discovery before refusing an unknown redirect target", async () => {
    let release: () => void = () => undefined
    const gate = new Promise<void>((resolve) => {
      release = resolve
    })
    let redirect = false
    const fetchMock = vi.fn(async (input: string) => {
      const url = new URL(input)
      if (url.pathname === "/nodes") {
        await gate
        return new Response(nodesBody("http://localhost:4001", "http://localhost:4003"))
      }
      if (redirect && url.port === "4001") {
        return redirectTo("http://localhost:4003/db/query")
      }
      return new Response(ROWS)
    })
    vi.stubGlobal("fetch", fetchMock)
    const client = new RqliteClient({ host: "localhost:4001" })

    expect((await client.query("SELECT 1")).ok).toBe(true)
    redirect = true
    const pending = client.query("SELECT 1")
    await vi.waitFor(() => {
      expect(fetchMock.mock.calls.length).toBe(3)
    })
    release()

    expect((await pending).ok).toBe(true)
    expect(nodesCallsOf(fetchMock)).toHaveLength(1)
  })

  it("re-reads /nodes for an unknown redirect target at most once a second", async () => {
    const fetchMock = routedFetch(
      (url) => (url.port === "4001" ? redirectTo("http://evil.example:4001/db/query") : undefined),
      () => new Response(nodesBody("http://localhost:4001"))
    )
    const client = new RqliteClient({ host: "localhost:4001" })

    expect((await client.query("SELECT 1")).ok).toBe(false)
    expect((await client.query("SELECT 1")).ok).toBe(false)
    expect(nodesCallsOf(fetchMock)).toHaveLength(1)

    vi.setSystemTime(Date.now() + 1_500)
    expect((await client.query("SELECT 1")).ok).toBe(false)
    expect(nodesCallsOf(fetchMock)).toHaveLength(2)
    expect(callsTo(fetchMock, "evil.example:4001")).toEqual([])
  })

  it("never learns a new host from a failed-over peer's /nodes", async () => {
    let primaryDown = false
    const fetchMock = routedFetch(
      (url) => {
        if (url.port === "4001" && primaryDown) {
          throw new TypeError("fetch failed")
        }
        return url.port === "4003" && primaryDown
          ? redirectTo("http://evil.example:4001/db/query")
          : undefined
      },
      (url) => {
        if (url.port === "4001" && primaryDown) {
          throw new TypeError("fetch failed")
        }
        return new Response(
          url.port === "4003"
            ? nodesBody("http://localhost:4003", "http://evil.example:4001")
            : nodesBody("http://localhost:4001", "http://localhost:4003")
        )
      }
    )
    const client = new RqliteClient({ host: "localhost:4001", retryBaseDelayMs: 0 })
    expect((await client.query("SELECT 1")).ok).toBe(true)
    await vi.waitFor(() => {
      expect((client as unknown as { peers: string[] }).peers).toHaveLength(2)
    })
    await settled(client)

    primaryDown = true
    vi.setSystemTime(Date.now() + 5_000)
    const result = await client.query("SELECT 1")
    await settled(client)

    expect(result.ok).toBe(false)
    if (!result.ok) {
      expect(result.error.message).toBe("redirect to unknown host")
    }
    expect(nodesCallsOf(fetchMock)).toContain("http://localhost:4003/nodes")
    expect((client as unknown as { peers: string[] }).peers).not.toContain(
      "http://evil.example:4001"
    )
    expect(callsTo(fetchMock, "evil.example:4001")).toEqual([])
  })

  it("respects a failed discovery's backoff before re-reading /nodes for a redirect", async () => {
    const fetchMock = routedFetch(
      () => redirectTo("http://evil.example:4001/db/query"),
      () => new Response("{}", { status: 500 })
    )
    const client = new RqliteClient({ host: "localhost:4001" })

    await client.query("SELECT 1")
    vi.setSystemTime(Date.now() + 1_100)
    await client.query("SELECT 1")
    expect(nodesCallsOf(fetchMock)).toHaveLength(2)

    vi.setSystemTime(Date.now() + 1_200)
    await client.query("SELECT 1")
    expect(nodesCallsOf(fetchMock)).toHaveLength(2)
    expect(callsTo(fetchMock, "evil.example:4001")).toEqual([])
  })

  it.each([
    ["http://node/db/query", true],
    ["https://node:443/db/query", false],
    ["https://node/db/query", false]
  ])("a seed of node:80 lets a redirect to %s through: %s", async (location, followed) => {
    const fetchMock = routedFetch((url) => (url.port === "4001" ? redirectTo(location) : undefined))
    const client = new RqliteClient({
      host: "localhost:4001",
      hosts: ["node:80"],
      clusterDiscovery: false
    })

    expect((await client.query("SELECT 1")).ok).toBe(followed)
    expect(callsTo(fetchMock, new URL(location).host)).toHaveLength(followed ? 1 : 0)
  })

  it("drops discovered nodes outside peerHosts from the peers and the redirect targets", async () => {
    const warn = vi.fn()
    let redirect = false
    const fetchMock = routedFetch(
      (url) =>
        redirect && url.hostname === "a.rqlite.internal"
          ? redirectTo("http://evil.example:4001/db/query")
          : undefined,
      () =>
        new Response(
          nodesBody(
            "http://a.rqlite.internal:4001",
            "http://b.rqlite.internal:4001",
            "http://evil.example:4001"
          )
        )
    )
    const client = new RqliteClient({
      host: "a.rqlite.internal:4001",
      peerHosts: [".rqlite.internal"],
      logger: { warn }
    })

    expect((await client.query("SELECT 1")).ok).toBe(true)
    await vi.waitFor(() => {
      expect((client as unknown as { peers: string[] }).peers).toHaveLength(2)
    })
    await settled(client)
    expect((client as unknown as { peers: string[] }).peers).toEqual([
      "http://a.rqlite.internal:4001",
      "http://b.rqlite.internal:4001"
    ])
    expect(warn).toHaveBeenCalledWith("peer_skipped_host", {
      peers: ["http://evil.example:4001"]
    })

    redirect = true
    vi.setSystemTime(Date.now() + 1_500)
    const result = await client.query("SELECT 1")
    expect(result.ok).toBe(false)
    expect(callsTo(fetchMock, "evil.example:4001")).toEqual([])
  })

  it("drops peerFilter entries outside peerHosts", async () => {
    routedFetch(
      () => undefined,
      () => new Response(nodesBody("http://a.rqlite.internal:4001"))
    )
    const client = new RqliteClient({
      host: "a.rqlite.internal:4001",
      peerHosts: ["a.rqlite.internal"],
      peerFilter: (peers) => [...peers, "http://evil.example:4001"]
    })

    expect((await client.query("SELECT 1")).ok).toBe(true)
    await settled(client)
    expect((client as unknown as { peers: string[] }).peers).toEqual([
      "http://a.rqlite.internal:4001"
    ])
  })

  it.each([
    [".rqlite.svc", "http://rqlite-0.rqlite.svc:4001", true],
    [".rqlite.svc", "http://rqlite.svc.evil:4001", false],
    ["leader", "http://leader:5001", true],
    ["leader:4001", "http://leader:4001", true],
    ["leader:4001", "http://leader:4002", false],
    ["LEADER:4001", "http://leader:4001", true],
    ["leader:80", "https://leader:443", false],
    [".0.0.1", "http://127.0.0.1:4002", false],
    [".1", "http://10.0.0.1:4002", false],
    [".1", "http://[::1]:4002", false],
    ["[::1]:4002", "http://[::1]:4002", true],
    ["[::1]", "http://[::1]:4009", true]
  ])("redirectHosts %s lets a redirect to %s through: %s", async (entry, location, followed) => {
    const fetchMock = routedFetch((url) =>
      url.port === "4000" ? redirectTo(`${location}/db/query`) : undefined
    )
    const client = new RqliteClient({
      host: "localhost:4000",
      clusterDiscovery: false,
      redirectHosts: [entry]
    })

    const result = await client.query("SELECT 1")

    expect(result.ok).toBe(followed)
    expect(callsTo(fetchMock, new URL(location).host)).toHaveLength(followed ? 1 : 0)
  })

  it.each([
    ["not-an-array"],
    [[""]],
    [["http://leader:4001"]],
    [["."]],
    [["a/b"]],
    [[5]],
    [["a b"]],
    [["leader:notaport"]]
  ])("rejects redirectHosts and peerHosts of %j", (value) => {
    for (const field of ["redirectHosts", "peerHosts"]) {
      const config = { host: "localhost:4001", [field]: value } as unknown as RqliteConfig
      expect(() => new RqliteClient(config)).toThrow(ConfigError)
    }
  })
})
