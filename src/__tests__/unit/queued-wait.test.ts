import { afterEach, describe, expect, it, vi } from "vitest"

import { RqliteClient } from "../../client"
import { ConnectionError, QueryError } from "../../errors"
import { settle } from "../settle"

// qualithm/pm#4925: `wait` only waits for a queue flush, needs `queue`, and gives up before the
// client does.

function stub(response: () => Response): ReturnType<typeof vi.fn> {
  const fetchMock = vi.fn(async () => Promise.resolve(response()))
  vi.stubGlobal("fetch", fetchMock)
  return fetchMock
}

function createClient(timeoutMs?: number): RqliteClient {
  return new RqliteClient({
    host: "localhost:4001",
    clusterDiscovery: false,
    maxRetries: 3,
    retryBaseDelayMs: 0,
    timeoutMs
  })
}

const queued = (): Response => new Response('{"results":[],"sequence_number":7}')

describe("queued wait", () => {
  afterEach(() => {
    vi.unstubAllGlobals()
  })

  it("rejects wait without queue and sends nothing", async () => {
    const fetchMock = stub(queued)

    const result = await settle(
      createClient().execute("INSERT INTO t VALUES(1)", undefined, {
        wait: true
      })
    )

    expect(!result.ok && result.error).toBeInstanceOf(QueryError)
    expect(!result.ok && result.error.message).toBe("wait requires queue")
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it.each([
    [undefined, undefined, "8000ms"],
    [2_000, undefined, "1600ms"],
    [10_000, 500, "400ms"],
    [10_000, 1, "1ms"]
  ])(
    "sends a timeout below the request timeout (client %s, call %s)",
    async (clientTimeout, callTimeout, want) => {
      const fetchMock = stub(queued)

      const result = await settle(
        createClient(clientTimeout).executeBatch(["INSERT INTO t VALUES(1)"], {
          queue: true,
          wait: true,
          timeoutMs: callTimeout
        })
      )

      expect(result.ok).toBe(true)
      const url = new URL(String(fetchMock.mock.calls[0]?.[0]))
      expect(url.searchParams.has("queue")).toBe(true)
      expect(url.searchParams.has("wait")).toBe(true)
      expect(url.searchParams.get("timeout")).toBe(want)
    }
  )

  it("sends no timeout for a queued write that doesn't wait", async () => {
    const fetchMock = stub(queued)

    await settle(createClient().execute("INSERT INTO t VALUES(1)", [], { queue: true }))

    expect(new URL(String(fetchMock.mock.calls[0]?.[0])).searchParams.has("timeout")).toBe(false)
  })

  it("maps a 408 from a queued wait to an outcome-unknown QueryError, sent once", async () => {
    const fetchMock = stub(() => new Response("timeout", { status: 408 }))

    const result = await settle(
      createClient().execute("INSERT INTO t VALUES(1)", [], {
        queue: true,
        wait: true
      })
    )

    expect(fetchMock).toHaveBeenCalledTimes(1)
    expect(result.ok).toBe(false)
    if (!result.ok) {
      expect(result.error).toBeInstanceOf(QueryError)
      expect(result.error.message).toBe("queued write did not flush before the timeout")
      expect(QueryError.isError(result.error) && result.error.outcomeUnknown).toBe(true)
      expect(result.error.cause).toBeInstanceOf(ConnectionError)
    }
  })

  it("leaves a 408 without wait as a ConnectionError carrying the status", async () => {
    stub(() => new Response("timeout", { status: 408 }))

    const result = await settle(createClient().execute("INSERT INTO t VALUES(1)"))

    expect(!result.ok && ConnectionError.isError(result.error) && result.error.status).toBe(408)
  })
})
