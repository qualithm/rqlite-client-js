import { afterEach, describe, expect, it, vi } from "vitest"

import { RqliteClient } from "../../client"
import { QueryError } from "../../errors"
import { settle } from "../settle"

function stubFetch(): ReturnType<typeof vi.fn> {
  const fetchMock = vi.fn(async () =>
    Promise.resolve(new Response('{"results":[{"last_insert_id":1,"rows_affected":1}]}'))
  )
  vi.stubGlobal("fetch", fetchMock)
  return fetchMock
}

function createClient(): RqliteClient {
  return new RqliteClient({ host: "localhost:4001", clusterDiscovery: false })
}

describe("ill-formed string parameters", () => {
  afterEach(() => {
    vi.unstubAllGlobals()
  })

  it.each([
    ["a lone high surrogate", "a\uD800b"],
    ["a lone low surrogate", "\uDC00"],
    ["reversed surrogates", "\uDC00\uD800"]
  ])("returns a QueryError and sends nothing for %s", async (_name, value) => {
    const fetchMock = stubFetch()

    const result = await settle(createClient().execute("INSERT INTO t VALUES(?)", [value]))

    expect(result.ok).toBe(false)
    expect(!result.ok && result.error).toBeInstanceOf(QueryError)
    expect(!result.ok && result.error.message).toBe(
      "statement has a string that is not well-formed utf-16"
    )
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it("checks named parameters, their names and statement objects", async () => {
    const fetchMock = stubFetch()
    const client = createClient()

    const named = await settle(client.executeBatch([["INSERT INTO t VALUES(:v)", { v: "\uD800" }]]))
    const key = await settle(
      client.executeBatch([["INSERT INTO t VALUES(:v)", { ["\uD800"]: "x" }]])
    )
    const object = await settle(
      client.executeBatch([{ sql: "INSERT INTO t VALUES(?)", params: ["\uDFFF"] }])
    )
    const sql = await settle(client.executeBatch(["SELECT '\uD800'"]))

    for (const result of [named, key, object, sql]) {
      expect(!result.ok && result.error).toBeInstanceOf(QueryError)
    }
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it("sends an astral character unchanged", async () => {
    const fetchMock = stubFetch()

    const result = await settle(createClient().execute("INSERT INTO t VALUES(?)", ["😀 \u{1F600}"]))

    expect(result.ok).toBe(true)
    const init = fetchMock.mock.calls[0]?.[1] as RequestInit | undefined
    expect(JSON.parse(init?.body as string)).toEqual([["INSERT INTO t VALUES(?)", "😀 😀"]])
  })
})
