import { beforeEach, describe, expect, it, vi } from "vitest"

import { RqliteClient } from "../../client"
import { QueryError, type RqliteClientError } from "../../errors"
import type { Result } from "../../result"
import type { FetchFunction, SqlParam, Statement } from "../../types"
import { settle } from "../settle"

// qualithm/pm#5355: a value JSON would turn into null is refused, not bound as NULL.

let fetchMock: ReturnType<typeof vi.fn<FetchFunction>>
let client: RqliteClient

beforeEach(() => {
  fetchMock = vi.fn<FetchFunction>(async () =>
    Promise.resolve(new Response('{"results":[{"rows_affected":1},{"rows_affected":1}]}'))
  )
  client = new RqliteClient({ host: "localhost:4001", clusterDiscovery: false, fetch: fetchMock })
})

function expectRefused(result: Result<unknown, RqliteClientError>, message: string): void {
  expect(result.ok).toBe(false)
  const { error } = result as { error: RqliteClientError }
  expect(error).toBeInstanceOf(QueryError)
  expect(error.message).toBe(message)
  expect(fetchMock).not.toHaveBeenCalled()
}

type Single = (params: SqlParam[]) => Promise<Result<unknown, RqliteClientError>>
type Batch = (statements: Statement[]) => Promise<Result<unknown, RqliteClientError>>

describe.each<[string, Single]>([
  ["execute", async (params) => settle(client.execute("UPDATE t SET a = ?, b = ?", params))],
  ["query", async (params) => settle(client.query("SELECT ?, ?", params))]
])("%s", (_name, call) => {
  it.each([NaN, Infinity, -Infinity])("refuses %s", async (value) => {
    expectRefused(await call([1, value]), "statement 0: parameter 1 is not a finite number")
  })
})

describe.each<[string, Batch]>([
  ["executeBatch", async (statements) => settle(client.executeBatch(statements))],
  ["queryBatch", async (statements) => settle(client.queryBatch(statements))],
  ["requestBatch", async (statements) => settle(client.requestBatch(statements))]
])("%s", (_name, call) => {
  const sparse: unknown[] = ["SELECT ?, ?"]
  sparse[2] = 5

  it.each<[string, unknown, string]>([
    ["undefined", ["SELECT ?", undefined], "0 is undefined; pass null to bind NULL"],
    ["a hole", sparse, "0 is undefined; pass null to bind NULL"],
    ["a function", ["SELECT ?", () => 1], "0 is a function"],
    ["a symbol", ["SELECT ?", Symbol("s")], "0 is a symbol"],
    ["NaN in an object statement", { sql: "SELECT ?", params: [NaN] }, "0 is not a finite number"],
    ["NaN in a named parameter", ["SELECT :n", { n: NaN }], ":n is not a finite number"]
  ])("refuses %s and names the statement", async (_value, statement, problem) => {
    const result = await call(["SELECT 1", statement as Statement])

    expectRefused(result, `statement 1: parameter ${problem}`)
    expect((result as { error: QueryError }).error.statementIndex).toBe(1)
  })

  it("sends null, a nested array and a named null unchanged", async () => {
    const statements = [
      ["SELECT ?, ?", null, [1, 2]],
      ["SELECT :a", { a: null }]
    ] as unknown as Statement[]

    await call(statements)

    const { body } = fetchMock.mock.calls[0]?.[1] as { body: string }
    expect(JSON.parse(body)).toEqual(statements)
  })
})
