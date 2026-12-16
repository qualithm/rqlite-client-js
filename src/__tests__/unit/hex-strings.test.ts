import { beforeEach, describe, expect, it, vi } from "vitest"

import { RqliteClient } from "../../client"
import { QueryError, type RqliteClientError } from "../../errors"
import type { Result } from "../../result"
import type { FetchFunction } from "../../types"
import { settle } from "../settle"

// qualithm/pm#5356: rqlite stores a string shaped like x'<hex>' as a BLOB, so the client refuses it.

let fetchMock: ReturnType<typeof vi.fn<FetchFunction>>

function createClient(allowHexBlobStrings?: boolean): RqliteClient {
  return new RqliteClient({
    host: "localhost:4001",
    clusterDiscovery: false,
    fetch: fetchMock,
    allowHexBlobStrings
  })
}

beforeEach(() => {
  fetchMock = vi.fn<FetchFunction>(async () =>
    Promise.resolve(new Response('{"results":[{"rows_affected":1}]}'))
  )
})

type Send = (client: RqliteClient, value: string) => Promise<Result<unknown, RqliteClientError>>

const SENDERS: [name: string, param: string, send: Send][] = [
  ["execute", "0", async (client, value) => settle(client.execute("UPDATE t SET a = ?", [value]))],
  ["query", "0", async (client, value) => settle(client.query("SELECT ?", [value]))],
  [
    "executeBatch",
    "1",
    async (client, value) => settle(client.executeBatch([["SELECT ?, ?", 1, value]]))
  ],
  [
    "queryBatch",
    ":v",
    async (client, value) => settle(client.queryBatch([["SELECT :v", { v: value }]]))
  ],
  [
    "requestBatch",
    "0",
    async (client, value) => settle(client.requestBatch([{ sql: "SELECT ?", params: [value] }]))
  ]
]

// Each edge of rqlite's ParseHex.
const CONVERTED = ["x'cafe'", "X'CAFE'", " x'00' ", "\n\u00a0X'aB'\t", "\u0085x'00'", "x''"]
const KEPT_AS_TEXT = ["x'abc'", "x'zz'", "x'", "cafe", "a x'00'", "x'00' b", "\ufeffx'00'", "x'00"]

describe.each(SENDERS)("%s", (_name, param, send) => {
  it.each(CONVERTED)("refuses %j, naming the parameter", async (value) => {
    const result = await send(createClient(), value)

    expect(result.ok).toBe(false)
    const { error } = result as { error: RqliteClientError }
    expect(error).toBeInstanceOf(QueryError)
    expect(error.message).toContain(`statement 0: parameter ${param} is a string rqlite`)
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it.each(KEPT_AS_TEXT)("sends %j", async (value) => {
    await send(createClient(), value)

    expect(fetchMock).toHaveBeenCalledTimes(1)
  })

  it("sends it unchanged with allowHexBlobStrings", async () => {
    await send(createClient(true), "x'cafe'")

    expect(fetchMock.mock.calls[0]?.[1]?.body).toContain("x'cafe'")
  })
})
