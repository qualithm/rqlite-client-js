import { afterEach, describe, expect, expectTypeOf, it, vi } from "vitest"

import { RqliteClient } from "../../client"
import { toRows, toRowsPaginated } from "../../result"
import type { SqlStatement, Statement } from "../../types"
import { settle } from "../settle"

// qualithm/pm#4902: batch statements are typed, SqlStatement objects are sent the way rqlite
// reads them, and toRows takes a row type.

function respond(results: unknown[]): ReturnType<typeof vi.fn> {
  const fetchMock = vi.fn().mockResolvedValue({
    ok: true,
    status: 200,
    json: vi.fn().mockResolvedValue({ results }),
    text: vi.fn().mockResolvedValue(""),
    headers: new Headers()
  })
  vi.stubGlobal("fetch", fetchMock)
  return fetchMock
}

const client = (): RqliteClient =>
  new RqliteClient({ host: "localhost:4001", clusterDiscovery: false })

describe("Statement", () => {
  afterEach(() => {
    vi.unstubAllGlobals()
  })

  it("accepts every statement form", () => {
    expectTypeOf<"SELECT 1">().toExtend<Statement>()
    expectTypeOf<["INSERT INTO t VALUES(?, ?)", 1, "a"]>().toExtend<Statement>()
    expectTypeOf<["INSERT INTO t VALUES(:id)", { id: 1 }]>().toExtend<Statement>()
    expectTypeOf<{ sql: "SELECT ?"; params: [1] }>().toExtend<Statement>()
    expectTypeOf<42>().not.toExtend<Statement>()
    expectTypeOf<[42]>().not.toExtend<Statement>()
    expectTypeOf<{ text: "SELECT 1" }>().not.toExtend<Statement>()
    expectTypeOf<RqliteClient["executeBatch"]>().parameter(0).toEqualTypeOf<Statement[]>()
    expectTypeOf<RqliteClient["queryBatch"]>().parameter(0).toEqualTypeOf<Statement[]>()
    expectTypeOf<RqliteClient["requestBatch"]>().parameter(0).toEqualTypeOf<Statement[]>()
  })

  it("sends a SqlStatement object as [sql, ...params], beside the other forms", async () => {
    const fetchMock = respond([{}, {}, {}, {}])
    const statements: Statement[] = [
      { sql: "INSERT INTO t VALUES(?, ?)", params: [1, "a"] } satisfies SqlStatement,
      { sql: "DELETE FROM t" },
      ["INSERT INTO t VALUES(:id)", { id: 2 }],
      "UPDATE t SET x = 1"
    ]

    const result = await settle(client().executeBatch(statements))

    expect(result.ok).toBe(true)
    const init = fetchMock.mock.calls[0][1] as RequestInit
    expect(JSON.parse(init.body as string)).toEqual([
      ["INSERT INTO t VALUES(?, ?)", 1, "a"],
      ["DELETE FROM t"],
      ["INSERT INTO t VALUES(:id)", { id: 2 }],
      "UPDATE t SET x = 1"
    ])
  })

  it("tags a SqlStatement SELECT as a query in requestBatch", async () => {
    respond([{ columns: ["x"], types: ["integer"], values: [[1]] }])

    const result = await settle(client().requestBatch([{ sql: "SELECT 1" }]))

    expect(result.ok && result.value[0].type).toBe("query")
  })
})

describe("toRows row type", () => {
  type User = { id: number; name: string }
  const result = { columns: ["id", "name"], values: [[1, "Ann"]] }

  it("returns the row type asked for", () => {
    expectTypeOf(toRows<User>(result)).toEqualTypeOf<User[]>()
    expectTypeOf(toRows(result)).toEqualTypeOf<Record<string, unknown>[]>()
    expectTypeOf(
      toRowsPaginated<User>({ rows: result, offset: 0, hasMore: false, pageSize: 1 }).rows
    ).toEqualTypeOf<User[]>()
    expect(toRows<User>(result)[0].name).toBe("Ann")
  })
})
