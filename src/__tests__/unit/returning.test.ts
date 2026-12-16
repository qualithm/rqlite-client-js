import { afterEach, describe, expect, it, vi } from "vitest"

import { RqliteClient } from "../../client"
import { settle } from "../settle"

// qualithm/pm#5321: rqlite answers a statement with RETURNING with rows instead of a count.

function respond(body: unknown): void {
  vi.stubGlobal(
    "fetch",
    vi.fn(async () => Promise.resolve(new Response(JSON.stringify(body))))
  )
}

function createClient(): RqliteClient {
  return new RqliteClient({ host: "localhost:4001", clusterDiscovery: false })
}

const RETURNED = { columns: ["id"], types: ["integer"], values: [[9], [10]] }

describe("RETURNING", () => {
  afterEach(() => {
    vi.unstubAllGlobals()
  })

  it("counts and exposes the rows execute() returns", async () => {
    respond({ results: [RETURNED] })

    const result = await settle(
      createClient().execute("UPDATE t SET v = 1 WHERE id > 8 RETURNING id")
    )

    expect(result.ok && result.value).toEqual({
      lastInsertId: 0,
      rowsAffected: 2,
      time: undefined,
      rows: { columns: ["id"], types: ["integer"], values: [[9], [10]] }
    })
  })

  it("reads RETURNING rows per statement in executeBatch()", async () => {
    respond({
      results: [
        { last_insert_id: 3, rows_affected: 1 },
        { columns: ["id"], types: ["integer"] }
      ]
    })

    const result = await settle(
      createClient().executeBatch([
        "INSERT INTO t(v) VALUES(1)",
        "DELETE FROM t WHERE v = 0 RETURNING id"
      ])
    )

    expect(result.ok && result.value).toEqual([
      { lastInsertId: 3, rowsAffected: 1, time: undefined },
      {
        lastInsertId: 0,
        rowsAffected: 0,
        time: undefined,
        rows: { columns: ["id"], types: ["integer"], values: [] }
      }
    ])
  })

  it("returns the rows of a write in requestBatch() as a query result", async () => {
    respond({ results: [RETURNED, { columns: ["x"], types: ["integer"], values: [[1]] }] })

    const result = await settle(
      createClient().requestBatch([["UPDATE t SET v = ? RETURNING id", 1], "SELECT 1 AS x"])
    )

    expect(result.ok && result.value).toEqual([
      { type: "query", columns: ["id"], types: ["integer"], values: [[9], [10]], time: undefined },
      { type: "query", columns: ["x"], types: ["integer"], values: [[1]], time: undefined }
    ])
  })

  it("keeps a reported count over the row count", async () => {
    respond({ results: [{ ...RETURNED, rows_affected: 5, last_insert_id: 7 }] })

    const result = await settle(createClient().execute("INSERT INTO t(v) VALUES(1) RETURNING id"))

    expect(result.ok && result.value.rowsAffected).toBe(5)
    expect(result.ok && result.value.lastInsertId).toBe(7)
  })

  it("leaves a result without columns as before", async () => {
    respond({ results: [{ last_insert_id: 1, rows_affected: 1 }] })

    const result = await settle(createClient().execute("INSERT INTO t(v) VALUES(1)"))

    expect(result.ok && result.value).toEqual({ lastInsertId: 1, rowsAffected: 1, time: undefined })
    expect(result.ok && "rows" in result.value).toBe(false)
  })
})
