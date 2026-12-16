import { createServer, type Server } from "node:http"
import type { AddressInfo } from "node:net"

import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest"

import { RqliteClient } from "../../client"
import { settle } from "../settle"

// qualithm/pm#4888: a write fails over only when the runtime's real fetch error proves it was never
// sent. These tests use the real fetch and sockets, so they check each runtime's own error shape
// (Bun, Node and Deno run this suite in CI).

let seed: Server
let seedHost: string
let closedHost: string
let writes = 0

/** Listen on a free local port. */
async function listen(server: Server): Promise<string> {
  await new Promise<void>((resolve) => {
    server.listen(0, "127.0.0.1", resolve)
  })
  return `127.0.0.1:${String((server.address() as AddressInfo).port)}`
}

beforeAll(async () => {
  seed = createServer((request, response) => {
    if (request.url?.startsWith("/db/execute") === true) {
      writes++
    }
    response.writeHead(200, { "Content-Type": "application/json" })
    response.end('{"results":[{"last_insert_id":1,"rows_affected":1}]}')
  })
  seedHost = await listen(seed)

  // A port that was just free and is now closed refuses connections.
  const closed = createServer()
  closedHost = await listen(closed)
  await new Promise<void>((resolve) =>
    closed.close(() => {
      resolve()
    })
  )
})

afterAll(async () => {
  await new Promise<void>((resolve) =>
    seed.close(() => {
      resolve()
    })
  )
})

function client(host: string): RqliteClient {
  return new RqliteClient({
    host,
    hosts: [seedHost],
    clusterDiscovery: false,
    retryBaseDelayMs: 1,
    timeoutMs: 5_000
  })
}

describe("a write whose first host is down", () => {
  it("fails over to a seed when the first host refuses the connection", async () => {
    const before = writes

    const result = await settle(client(closedHost).execute("INSERT INTO t VALUES(1)"))

    expect(result.ok).toBe(true)
    expect(writes).toBe(before + 1)
  })

  it("fails over to a seed when the first host doesn't resolve", async () => {
    const before = writes

    const result = await settle(
      client("no-such-host.invalid:4001").execute("INSERT INTO t VALUES(1)")
    )

    expect(result.ok).toBe(true)
    expect(writes).toBe(before + 1)
  })
})

describe("Deno's connect error shape", () => {
  /** Deno's fetch error: no code, the phase only in the cause's message. */
  function denoError(detail: string): TypeError {
    return new TypeError("fetch failed", {
      cause: new Error(`error sending request for url (http://a:4001/db/execute): ${detail}`)
    })
  }

  const ok = {
    ok: true,
    status: 200,
    json: vi.fn().mockResolvedValue({ results: [{ last_insert_id: 1, rows_affected: 1 }] }),
    text: vi.fn().mockResolvedValue(""),
    headers: new Headers()
  }

  afterEach(() => {
    vi.unstubAllGlobals()
  })

  it("counts a Connect failure as never sent, so a write fails over", async () => {
    const fetchMock = vi
      .fn()
      .mockRejectedValueOnce(
        denoError("client error (Connect): tcp connect error: Connection refused (os error 61)")
      )
      .mockResolvedValueOnce(ok)
    vi.stubGlobal("fetch", fetchMock)

    const result = await settle(client("a:4001").execute("INSERT INTO t VALUES(1)"))

    expect(result.ok).toBe(true)
    expect(fetchMock).toHaveBeenCalledTimes(2)
  })

  it("doesn't resend a write after a failure past the connect phase", async () => {
    const fetchMock = vi
      .fn()
      .mockRejectedValueOnce(denoError("connection closed before message completed"))
      .mockResolvedValueOnce(ok)
    vi.stubGlobal("fetch", fetchMock)

    const result = await settle(client("a:4001").execute("INSERT INTO t VALUES(1)"))

    expect(result.ok).toBe(false)
    expect(fetchMock).toHaveBeenCalledTimes(1)
  })
})
