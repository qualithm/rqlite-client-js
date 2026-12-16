import { afterEach, describe, expect, it, vi } from "vitest"

import { RqliteClient } from "../../client"
import { QueryError } from "../../errors"
import type { RqliteConfig, Statement } from "../../types"
import { settle } from "../settle"

// qualithm/pm#4885: 64-bit integers, bigint parameters and server timings.

type Call = { url: string; body: string | undefined }

function respond(text: string): Call[] {
  const calls: Call[] = []
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string, init?: RequestInit) => {
      calls.push({ url, body: init?.body as string | undefined })
      return Promise.resolve(new Response(text, { status: 200 }))
    })
  )
  return calls
}

function createClient(config: Partial<RqliteConfig> = {}): RqliteClient {
  return new RqliteClient({ host: "localhost:4001", clusterDiscovery: false, ...config })
}

describe("bigints", () => {
  afterEach(() => {
    vi.restoreAllMocks()
  })

  const big =
    '{"results":[{"columns":["id"],"types":["integer"],"values":[[1653314298877648934]]}]}'

  it("reads an INTEGER beyond 2^53 exactly when on", async () => {
    respond(big)

    const result = await settle(createClient({ bigints: true }).query("SELECT 1653314298877648934"))

    expect(result.ok && result.value.values).toEqual([[1653314298877648934n]])
  })

  it("reads a last_insert_id beyond 2^53 exactly when on", async () => {
    respond('{"results":[{"last_insert_id":9223372036854775807,"rows_affected":1}]}')

    const result = await settle(createClient({ bigints: true }).execute("INSERT INTO t VALUES(1)"))

    expect(result.ok && result.value.lastInsertId).toBe(9223372036854775807n)
  })

  it("rounds an INTEGER beyond 2^53 when off", async () => {
    respond(big)

    const result = await settle(createClient().query("SELECT 1653314298877648934"))

    expect(result.ok && result.value.values).toEqual([[1653314298877648896]])
  })

  it("sends a bigint parameter as a bare JSON number", async () => {
    const calls = respond('{"results":[{"last_insert_id":1,"rows_affected":1}]}')

    await settle(createClient().execute("INSERT INTO t VALUES(?)", [1653314298877648934n]))

    expect(calls[0].body).toBe('[["INSERT INTO t VALUES(?)",1653314298877648934]]')
  })

  it("returns an err Result when the statements can't be encoded", async () => {
    const calls = respond('{"results":[]}')
    const circular: unknown[] = []
    circular.push(circular)

    const result = await settle(createClient().executeBatch([circular] as unknown as Statement[]))

    expect(result.ok).toBe(false)
    expect(!result.ok && QueryError.isError(result.error)).toBe(true)
    expect(!result.ok && result.error.message).toBe("statements cannot be encoded as json")
    expect(calls).toHaveLength(0)
  })

  it("fails cleanly on a body that isn't JSON when on", async () => {
    respond("{not json")

    const result = await settle(createClient({ bigints: true }).query("SELECT 1"))

    expect(!result.ok && result.error.message).toBe("failed to parse response as JSON")
  })

  it("decodes a custom fetch's body-less response through text() when on", async () => {
    const text = vi.fn().mockResolvedValue(big)
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue({ ok: true, status: 200, body: null, text, headers: new Headers() })
    )

    const result = await settle(createClient({ bigints: true }).query("SELECT 1653314298877648934"))

    expect(result.ok && result.value.values).toEqual([[1653314298877648934n]])
  })
})

describe("timings", () => {
  afterEach(() => {
    vi.restoreAllMocks()
  })

  const timed = '{"results":[{"last_insert_id":1,"rows_affected":1,"time":0.0042}]}'
  const methods: [string, (client: RqliteClient) => Promise<unknown>][] = [
    ["execute", async (c) => c.execute("INSERT INTO t VALUES(1)")],
    ["query", async (c) => c.query("SELECT 1")],
    ["requestBatch", async (c) => c.requestBatch([["INSERT INTO t VALUES(1)"]])]
  ]

  for (const [name, call] of methods) {
    it(`asks rqlite for timings on ${name} when on`, async () => {
      const calls = respond(timed)

      await call(createClient({ timings: true }))

      expect(new URL(calls[0].url).searchParams.has("timings")).toBe(true)
    })

    it(`leaves timings out of ${name} when off`, async () => {
      const calls = respond(timed)

      await call(createClient())

      expect(new URL(calls[0].url).searchParams.has("timings")).toBe(false)
    })
  }

  it("reports rqlite's time when on", async () => {
    respond(timed)

    const result = await settle(createClient({ timings: true }).execute("INSERT INTO t VALUES(1)"))

    expect(result.ok && result.value.time).toBe(0.0042)
  })

  it("leaves time undefined when rqlite sends none", async () => {
    respond('{"results":[{"last_insert_id":1,"rows_affected":1}]}')

    const result = await settle(createClient().execute("INSERT INTO t VALUES(1)"))

    expect(result.ok && result.value.time).toBeUndefined()
  })
})
