import { afterEach, describe, expect, it, vi } from "vitest"

import { RqliteClient } from "../../client"
import { ConnectionError, type RqliteClientError } from "../../errors"
import type { Result } from "../../result"
import type { RqliteConfig } from "../../types"
import { settle } from "../settle"

// qualithm/pm#5351: a transport that fails while the body is read is a connection failure, not bad
// JSON: a read moves to the next peer, and a write isn't resent.

const ROWS = '{"results":[{"columns":["x"],"types":["integer"],"values":[[1]]}]}'

/** A 200 whose body sends half a document, then fails with `error`. */
function brokenBody(error: Error): Response {
  let pulls = 0
  return new Response(
    new ReadableStream<Uint8Array>({
      pull(controller) {
        if (pulls++ === 0) {
          controller.enqueue(new TextEncoder().encode(ROWS.slice(0, 20)))
        } else {
          controller.error(error)
        }
      }
    })
  )
}

/** A 200 whose body sends half a document, then stalls until the request's signal aborts. */
function stalledBody(init?: RequestInit): Response {
  return new Response(
    new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new TextEncoder().encode(ROWS.slice(0, 20)))
        init?.signal?.addEventListener("abort", () => {
          controller.error(new DOMException("signal is aborted", "AbortError"))
        })
      }
    })
  )
}

function createClient(config: Partial<RqliteConfig> = {}): RqliteClient {
  return new RqliteClient({
    host: "localhost:4001",
    hosts: ["localhost:4003"],
    clusterDiscovery: false,
    retryBaseDelayMs: 0,
    ...config
  })
}

function connectionError(result: Result<unknown, RqliteClientError>): ConnectionError {
  expect(result.ok).toBe(false)
  const { error } = result as { error: unknown }
  expect(error).toBeInstanceOf(ConnectionError)
  return error as ConnectionError
}

describe("failures while reading the body", () => {
  afterEach(() => {
    vi.unstubAllGlobals()
  })

  it.each([
    ["a TypeError", new TypeError("terminated")],
    ["a socket reset", Object.assign(new Error("socket closed"), { code: "ECONNRESET" })]
  ])("moves a read to the next peer after %s", async (_name, error) => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(brokenBody(error))
      .mockResolvedValueOnce(new Response(ROWS))
    vi.stubGlobal("fetch", fetchMock)

    const result = await settle(createClient().query("SELECT 1"))

    expect(result).toMatchObject({ ok: true, value: { values: [[1]] } })
    expect(String(fetchMock.mock.calls[1]?.[0])).toContain("localhost:4003")
  })

  it("doesn't resend a write, and keeps the stream's error as the cause", async () => {
    const reset = new TypeError("terminated")
    const fetchMock = vi.fn().mockResolvedValue(brokenBody(reset))
    vi.stubGlobal("fetch", fetchMock)

    const error = connectionError(await settle(createClient().execute("DELETE FROM t")))

    expect(error.message).toBe("network error")
    expect(error.cause).toBe(reset)
    expect(fetchMock).toHaveBeenCalledTimes(1)
  })

  it("reports a body that stalls past the timeout as timed out", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async (_url: string, init?: RequestInit) => Promise.resolve(stalledBody(init)))
    )

    const error = connectionError(
      await settle(createClient({ timeoutMs: 20, maxRetries: 0 }).query("SELECT 1"))
    )

    expect(error.message).toBe("request timed out")
    expect(error.reason).toBe("timeout")
    expect((error.cause as Error).name).toBe("AbortError")
  })

  it("reports destroy() during a stalled body as destroyed", async () => {
    const fetchMock = vi.fn(async (_url: string, init?: RequestInit) =>
      Promise.resolve(stalledBody(init))
    )
    vi.stubGlobal("fetch", fetchMock)
    const client = createClient()

    const pending = settle(client.query("SELECT 1"))
    await vi.waitFor(() => {
      expect(fetchMock).toHaveBeenCalledTimes(1)
    })
    client.destroy()

    expect(connectionError(await pending).reason).toBe("destroyed")
    expect(fetchMock).toHaveBeenCalledTimes(1)
  })

  it.each([false, true])(
    "reports a complete non-JSON body as a parse error with its cause (bigints: %s)",
    async (bigints) => {
      const fetchMock = vi.fn().mockResolvedValue(new Response("<html>"))
      vi.stubGlobal("fetch", fetchMock)

      const error = connectionError(await settle(createClient({ bigints }).query("SELECT 1")))

      expect(error.message).toBe("failed to parse response as JSON")
      expect(error.cause).toBeInstanceOf(SyntaxError)
      expect(fetchMock).toHaveBeenCalledTimes(1)
    }
  )
})
