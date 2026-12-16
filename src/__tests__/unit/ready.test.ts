import { afterEach, describe, expect, it, vi } from "vitest"

import { RqliteClient } from "../../client"
import { ConnectionError, type RqliteClientError } from "../../errors"
import type { Result } from "../../result"
import { settle } from "../settle"

// qualithm/pm#5330: ready() answers for the configured host alone.

const READY = "[+]node ok\n[+]leader ok\n[+]store ok"

function createClient(): RqliteClient {
  return new RqliteClient({
    host: "localhost:4001",
    hosts: ["localhost:4003"],
    redirectHosts: ["localhost:4005"],
    retryBaseDelayMs: 0
  })
}

function connectionError(result: Result<unknown, RqliteClientError>): ConnectionError {
  expect(result.ok).toBe(false)
  const { error } = result as { error: unknown }
  expect(error).toBeInstanceOf(ConnectionError)
  return error as ConnectionError
}

function urls(fetchMock: ReturnType<typeof vi.fn>): string[] {
  return fetchMock.mock.calls.map(([url]) => String(url))
}

describe("ready() single-node contract", () => {
  afterEach(() => {
    vi.unstubAllGlobals()
  })

  it("names the node that answered", async () => {
    const fetchMock = vi.fn(async () => Promise.resolve(new Response(READY)))
    vi.stubGlobal("fetch", fetchMock)

    expect(await settle(createClient().ready())).toMatchObject({
      ok: true,
      value: { ready: true, url: "http://localhost:4001" }
    })
    expect(urls(fetchMock)).toEqual(["http://localhost:4001/readyz"])
  })

  it("rejects with an error naming the host when it refuses, without asking a peer", async () => {
    const refused = Object.assign(new Error("connect ECONNREFUSED"), { code: "ECONNREFUSED" })
    const fetchMock = vi.fn().mockRejectedValueOnce(refused).mockResolvedValue(new Response(READY))
    vi.stubGlobal("fetch", fetchMock)

    const error = connectionError(await settle(createClient().ready()))

    expect(error.url).toContain("localhost:4001")
    expect(error.cause).toBe(refused)
    expect(fetchMock).toHaveBeenCalledTimes(1)
  })

  it("doesn't follow a redirect", async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValue(
        new Response("", { status: 301, headers: { Location: "http://localhost:4005/readyz" } })
      )
    vi.stubGlobal("fetch", fetchMock)

    expect(connectionError(await settle(createClient().ready())).status).toBe(301)
    expect(fetchMock).toHaveBeenCalledTimes(1)
  })

  it("makes one attempt at a hung host", async () => {
    const fetchMock = vi.fn(
      async (_url: string, init?: RequestInit) =>
        new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener("abort", () => {
            reject(new DOMException("signal is aborted", "AbortError"))
          })
        })
    )
    vi.stubGlobal("fetch", fetchMock)

    const error = connectionError(await settle(createClient().ready({ timeoutMs: 20 })))

    expect(error.reason).toBe("timeout")
    expect(fetchMock).toHaveBeenCalledTimes(1)
  })
})
