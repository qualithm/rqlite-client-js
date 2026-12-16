import { afterEach, describe, expect, it, vi } from "vitest"

import { RqliteClient } from "../../client"
import { ConnectionError, type RqliteClientError } from "../../errors"
import type { Result } from "../../result"
import type { CallOptions, RqliteConfig } from "../../types"
import { settle } from "../settle"

// qualithm/pm#5339: data requests and ready() go through one transport, so one set of abort and
// timeout cases holds for both.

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

function createClient(config: Partial<RqliteConfig> = {}): RqliteClient {
  return new RqliteClient({
    host: "localhost:4001",
    clusterDiscovery: false,
    retryBaseDelayMs: 0,
    ...config
  })
}

type Call = (
  client: RqliteClient,
  options?: CallOptions
) => Promise<Result<unknown, RqliteClientError>>

const CALLS: [name: string, call: Call][] = [
  ["query()", async (client, options) => settle(client.query("SELECT 1", undefined, options))],
  ["ready()", async (client, options) => settle(client.ready(options))]
]

function connectionError(result: Result<unknown, RqliteClientError>): ConnectionError {
  expect(result.ok).toBe(false)
  const { error } = result as { error: unknown }
  expect(error).toBeInstanceOf(ConnectionError)
  return error as ConnectionError
}

afterEach(() => {
  vi.unstubAllGlobals()
})

describe.each(CALLS)("transport: %s", (_name, call) => {
  it("doesn't retry after the caller aborts", async () => {
    const fetchMock = hangingFetch()
    const controller = new AbortController()

    const pending = call(createClient(), { signal: controller.signal })
    await vi.waitFor(() => {
      expect(fetchMock).toHaveBeenCalledTimes(1)
    })
    controller.abort()

    expect(connectionError(await pending).reason).toBe("aborted")
    expect(fetchMock).toHaveBeenCalledTimes(1)
  })

  it("doesn't retry after destroy()", async () => {
    const fetchMock = hangingFetch()
    const client = createClient()

    const pending = call(client)
    await vi.waitFor(() => {
      expect(fetchMock).toHaveBeenCalledTimes(1)
    })
    client.destroy()

    expect(connectionError(await pending).reason).toBe("destroyed")
    expect(fetchMock).toHaveBeenCalledTimes(1)
  })

  it("honours the call's timeoutMs over the client's", async () => {
    hangingFetch()
    const started = Date.now()

    const error = connectionError(
      await call(createClient({ maxRetries: 0, timeoutMs: 10_000 }), { timeoutMs: 20 })
    )

    expect(error.reason).toBe("timeout")
    expect(Date.now() - started).toBeLessThan(1_000)
  })
})

describe("ready() status mapping", () => {
  it("reports a 503 as not ready", async () => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response("", { status: 503 })))

    expect(await settle(createClient().ready())).toMatchObject({
      ok: true,
      value: { ready: false }
    })
  })

  it.each([404, 500])("reports a %i as an error carrying the status and body", async (status) => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response("broken", { status })))

    const error = connectionError(await settle(createClient().ready()))

    expect(error.status).toBe(status)
    expect(error.body).toBe("broken")
  })
})
