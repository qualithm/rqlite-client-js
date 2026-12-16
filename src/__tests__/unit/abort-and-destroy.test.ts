import { afterEach, describe, expect, it, vi } from "vitest"

import { RqliteClient } from "../../client"
import { ConnectionError } from "../../errors"
import { settle } from "../settle"

// qualithm/pm#5317: a caller abort or destroy() stops a request at once, without retrying, and says
// which it was.

/** A fetch that never answers until its signal aborts. */
function hangingFetch(): ReturnType<typeof vi.fn> {
  const fetchMock = vi.fn(
    async (_url: string, init?: RequestInit) =>
      new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener("abort", () => {
          reject(new DOMException("signal is aborted", "AbortError"))
        })
      })
  )
  vi.stubGlobal("fetch", fetchMock)
  return fetchMock
}

function createClient(timeoutMs = 5_000): RqliteClient {
  return new RqliteClient({
    host: "localhost:4001",
    hosts: ["localhost:4003"],
    clusterDiscovery: false,
    maxRetries: 3,
    retryBaseDelayMs: 1_000,
    timeoutMs
  })
}

function connectionError(result: { ok: boolean; error?: unknown }): ConnectionError {
  expect(result.ok).toBe(false)
  expect(result.error).toBeInstanceOf(ConnectionError)
  return result.error as ConnectionError
}

describe("abort and destroy", () => {
  afterEach(() => {
    vi.unstubAllGlobals()
  })

  it("stops a query after one fetch when the caller aborts, with the signal's reason", async () => {
    const fetchMock = hangingFetch()
    const controller = new AbortController()
    const reason = new Error("caller gave up")

    const pending = settle(
      createClient().query("SELECT 1", undefined, { signal: controller.signal })
    )
    await vi.waitFor(() => {
      expect(fetchMock).toHaveBeenCalledTimes(1)
    })
    const started = Date.now()
    controller.abort(reason)
    const error = connectionError(await pending)

    expect(Date.now() - started).toBeLessThan(100)
    expect(fetchMock).toHaveBeenCalledTimes(1)
    expect(error.message).toBe("request aborted")
    expect(error.reason).toBe("aborted")
    expect(error.cause).toBe(reason)
  })

  it("stops an in-flight query after one fetch on destroy()", async () => {
    const fetchMock = hangingFetch()
    const client = createClient()

    const pending = settle(client.query("SELECT 1"))
    await vi.waitFor(() => {
      expect(fetchMock).toHaveBeenCalledTimes(1)
    })
    client.destroy()
    const error = connectionError(await pending)

    expect(fetchMock).toHaveBeenCalledTimes(1)
    expect(error.message).toBe("client is destroyed")
    expect(error.reason).toBe("destroyed")
  })

  it("stops an in-flight ready() after one fetch on destroy()", async () => {
    const fetchMock = hangingFetch()
    const client = createClient()

    const pending = settle(client.ready())
    await vi.waitFor(() => {
      expect(fetchMock).toHaveBeenCalledTimes(1)
    })
    client.destroy()
    const error = connectionError(await pending)

    expect(fetchMock).toHaveBeenCalledTimes(1)
    expect(error.reason).toBe("destroyed")
  })

  it("ends the backoff sleep at once when the caller aborts, with no further fetch", async () => {
    const fetchMock = vi.fn(async () => Promise.reject(new TypeError("fetch failed")))
    vi.stubGlobal("fetch", fetchMock)
    const controller = new AbortController()

    const pending = settle(
      createClient().query("SELECT 1", undefined, { signal: controller.signal })
    )
    await vi.waitFor(() => {
      expect(fetchMock).toHaveBeenCalledTimes(1)
    })
    // The client is now sleeping before its first retry.
    const started = Date.now()
    controller.abort()
    const error = connectionError(await pending)

    expect(Date.now() - started).toBeLessThan(100)
    expect(fetchMock).toHaveBeenCalledTimes(1)
    expect(error.reason).toBe("aborted")
  })

  it("still reports a per-attempt timeout as timed out and retries the next peer", async () => {
    const fetchMock = hangingFetch()
    const client = new RqliteClient({
      host: "localhost:4001",
      hosts: ["localhost:4003"],
      clusterDiscovery: false,
      maxRetries: 1,
      retryBaseDelayMs: 0,
      timeoutMs: 20
    })

    const error = connectionError(await settle(client.query("SELECT 1")))

    expect(fetchMock).toHaveBeenCalledTimes(2)
    expect(String(fetchMock.mock.calls[1]?.[0])).toContain("localhost:4003")
    expect(error.message).toBe("request timed out")
    expect(error.reason).toBe("timeout")
  })
})
