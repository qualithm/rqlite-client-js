import { afterEach, describe, expect, it, vi } from "vitest"

import { RqliteClient } from "../../client"
import { AuthenticationError, ConfigError, QueryError, type RqliteClientError } from "../../errors"
import type { Result } from "../../result"
import type { RqliteAuth, RqliteConfig, SqlParam } from "../../types"
import { settle } from "../settle"

// qualithm/pm#5332: a failure before or between requests (the credential provider, the body, the
// host) is a typed error, never a raw rejection or a retried "connection" failure.

const missingFile = new Error("ENOENT: no such file")

function createClient(config: Partial<RqliteConfig> = {}): RqliteClient {
  return new RqliteClient({
    host: "localhost:4001",
    clusterDiscovery: false,
    retryBaseDelayMs: 0,
    ...config
  })
}

type Call = (client: RqliteClient) => Promise<Result<unknown, RqliteClientError>>

const CALLS: [name: string, call: Call][] = [
  ["get", async (client) => settle(client.get("/status"))],
  ["post", async (client) => settle(client.post("/db/query", []))],
  ["execute", async (client) => settle(client.execute("DELETE FROM t"))],
  ["executeBatch", async (client) => settle(client.executeBatch(["DELETE FROM t"]))],
  ["query", async (client) => settle(client.query("SELECT 1"))],
  ["queryBatch", async (client) => settle(client.queryBatch(["SELECT 1"]))],
  ["requestBatch", async (client) => settle(client.requestBatch(["SELECT 1"]))],
  ["status", async (client) => settle(client.status())],
  ["serverVersion", async (client) => settle(client.serverVersion())],
  ["ready", async (client) => settle(client.ready())],
  ["nodes", async (client) => settle(client.nodes())]
]

const PROVIDERS: [name: string, provider: () => RqliteAuth | Promise<RqliteAuth>][] = [
  [
    "throws",
    () => {
      throw missingFile
    }
  ],
  ["rejects", async () => Promise.reject(missingFile)]
]

function expectProviderFailure(result: Result<unknown, RqliteClientError>): void {
  expect(result.ok).toBe(false)
  const { error } = result as { error: RqliteClientError }
  expect(error).toBeInstanceOf(AuthenticationError)
  expect(error.message).toBe("credential provider failed")
  expect(error.cause).toBe(missingFile)
}

afterEach(() => {
  vi.unstubAllGlobals()
})

describe.each(CALLS)("%s with a failing authProvider", (_name, call) => {
  it.each(PROVIDERS)(
    "rejects with an AuthenticationError when it %s",
    async (_how, authProvider) => {
      const fetchMock = vi.fn()
      vi.stubGlobal("fetch", fetchMock)

      expectProviderFailure(await call(createClient({ authProvider })))
      expect(fetchMock).not.toHaveBeenCalled()
    }
  )

  it("rejects with an AuthenticationError, unretried, when it fails after a 401", async () => {
    const fetchMock = vi.fn(async () => Promise.resolve(new Response("", { status: 401 })))
    vi.stubGlobal("fetch", fetchMock)
    const authProvider = vi
      .fn<() => RqliteAuth>()
      .mockReturnValueOnce({ username: "u", password: "old" })
      .mockImplementation(() => {
        throw missingFile
      })

    expectProviderFailure(await call(createClient({ authProvider })))
    expect(fetchMock).toHaveBeenCalledTimes(1)
    expect(authProvider).toHaveBeenCalledTimes(2)
  })
})

describe("recovery and bad input", () => {
  it("asks the provider again on the call after a failure", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => Promise.resolve(new Response("{}")))
    )
    const authProvider = vi
      .fn<() => RqliteAuth>()
      .mockImplementationOnce(() => {
        throw missingFile
      })
      .mockReturnValue({ username: "u", password: "p" })
    const client = createClient({ authProvider })

    expectProviderFailure(await settle(client.status()))
    expect((await settle(client.status())).ok).toBe(true)
  })

  it("rejects with a QueryError and sends nothing for a body JSON can't carry", async () => {
    const fetchMock = vi.fn()
    vi.stubGlobal("fetch", fetchMock)
    const circular: Record<string, unknown> = {}
    circular.self = circular

    const result = await settle(
      createClient().execute("INSERT INTO t VALUES(?)", [circular as unknown as SqlParam])
    )

    expect(result.ok).toBe(false)
    expect((result as { error: unknown }).error).toBeInstanceOf(QueryError)
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it.each([{ host: "bad host:4001" }, { hosts: ["bad host:4001"] }])(
    "refuses an unparseable host at construction: %o",
    (config) => {
      expect(() => createClient(config)).toThrow(ConfigError)
    }
  )
})
