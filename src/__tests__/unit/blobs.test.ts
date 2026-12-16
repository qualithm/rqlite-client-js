import { beforeEach, describe, expect, it, vi } from "vitest"

import { RqliteClient } from "../../client"
import type { RqliteClientError } from "../../errors"
import type { Result } from "../../result"
import type { FetchFunction, Statement } from "../../types"
import { settle } from "../settle"

// qualithm/pm#5334: bytes bind as a BLOB and read back as bytes.

const BYTES = new Uint8Array([1, 2, 255])

let fetchMock: ReturnType<typeof vi.fn<FetchFunction>>
let client: RqliteClient

function respondWith(item: unknown): void {
  fetchMock.mockImplementation(async () =>
    Promise.resolve(new Response(JSON.stringify({ results: [item] })))
  )
}

function sentBody(): unknown {
  return JSON.parse(fetchMock.mock.calls[0]?.[1]?.body as string)
}

beforeEach(() => {
  fetchMock = vi.fn<FetchFunction>()
  client = new RqliteClient({ host: "localhost:4001", clusterDiscovery: false, fetch: fetchMock })
  respondWith({ columns: ["b"], types: ["blob"], values: [[[1, 2, 255], "AQL/", null, []]] })
})

type Batch = (statements: Statement[]) => Promise<Result<unknown, RqliteClientError>>

describe("binding bytes", () => {
  it("sends an execute() or query() parameter as a number array", async () => {
    await settle(client.execute("INSERT INTO b VALUES(?)", [BYTES]))
    expect(sentBody()).toEqual([["INSERT INTO b VALUES(?)", [1, 2, 255]]])

    fetchMock.mockClear()
    await settle(client.query("SELECT ?", [Buffer.from(BYTES)]))
    expect(sentBody()).toEqual([["SELECT ?", [1, 2, 255]]])
  })

  it.each<[string, Batch]>([
    ["executeBatch", async (statements) => settle(client.executeBatch(statements))],
    ["queryBatch", async (statements) => settle(client.queryBatch(statements))],
    ["requestBatch", async (statements) => settle(client.requestBatch(statements))]
  ])("sends %s parameters as number arrays, named and in objects too", async (_name, call) => {
    await call([
      ["SELECT ?, ?", 1, BYTES],
      ["SELECT :b", { b: BYTES, n: 1 }],
      { sql: "SELECT ?", params: [BYTES] }
    ])

    expect(sentBody()).toEqual([
      ["SELECT ?, ?", 1, [1, 2, 255]],
      ["SELECT :b", { b: [1, 2, 255], n: 1 }],
      ["SELECT ?", [1, 2, 255]]
    ])
  })
})

describe("reading BLOBs", () => {
  const ROWS = [[BYTES, "AQL/", null, new Uint8Array()]]

  it("asks for byte arrays and returns them as Uint8Array, leaving text alone", async () => {
    expect(await settle(client.query("SELECT b FROM t"))).toMatchObject({
      ok: true,
      value: { values: ROWS }
    })
    expect(fetchMock.mock.calls[0]?.[0]).toContain("blob_array=")
  })

  it("decodes RETURNING rows and requestBatch rows", async () => {
    expect(await settle(client.execute("INSERT INTO t VALUES(1) RETURNING b"))).toMatchObject({
      ok: true,
      value: { rows: { values: ROWS } }
    })
    expect(await settle(client.requestBatch(["SELECT b FROM t"]))).toMatchObject({
      ok: true,
      value: [{ values: ROWS }]
    })
  })
})
