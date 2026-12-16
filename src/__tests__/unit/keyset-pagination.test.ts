import { describe, expect, it, vi } from "vitest"

import { RqliteClient } from "../../client"
import { QueryError } from "../../errors"
import type { FetchFunction, PageResult, QueryResult, SqlValue } from "../../types"

// qualithm/pm#5328: keyset pages start after the last key seen, never by OFFSET.

type Walk = { pages: PageResult<QueryResult>[]; sent: unknown[]; error?: unknown }

/** Walk a query whose pages hold the given rows, and collect the statements it sent. */
async function walk(
  key: string | string[],
  columns: string[],
  pages: SqlValue[][][],
  { sql = "SELECT * FROM t", pageSize = 2 } = {}
): Promise<Walk> {
  const sent: unknown[] = []
  const client = new RqliteClient({
    host: "localhost:4001",
    clusterDiscovery: false,
    fetch: vi.fn<FetchFunction>(async (_url, init) => {
      sent.push((JSON.parse(init?.body as string) as unknown[])[0])
      const values = pages[sent.length - 1]
      return Promise.resolve(new Response(JSON.stringify({ results: [{ columns, values }] })))
    })
  })
  const seen: PageResult<QueryResult>[] = []
  try {
    for await (const page of client.queryPaginated(sql, ["p"], { mode: "keyset", key, pageSize })) {
      seen.push(page)
    }
  } catch (error) {
    return { pages: seen, sent, error }
  }
  return { pages: seen, sent }
}

describe("keyset pagination", () => {
  it("orders by the key and starts each page after the last one seen", async () => {
    const { pages, sent } = await walk(
      "id",
      ["name", "id"],
      [
        [
          ["a", 1],
          ["b", 4],
          ["c", 9]
        ],
        [["c", 9]]
      ]
    )

    const from = "SELECT * FROM (\nSELECT * FROM t\n) AS page"
    expect(sent).toEqual([
      [`${from} ORDER BY page."id" LIMIT ?`, "p", 3],
      [`${from} WHERE page."id" > ? ORDER BY page."id" LIMIT ?`, "p", 4, 3]
    ])
    expect(pages.flatMap((page) => page.rows.values)).toEqual([
      ["a", 1],
      ["b", 4],
      ["c", 9]
    ])
    expect(pages.map(({ offset, hasMore }) => [offset, hasMore])).toEqual([
      [0, true],
      [2, false]
    ])
  })

  it("compares a tiebreaker along with the key", async () => {
    const { sent } = await walk(
      ["at", "id"],
      ["id", "at"],
      [
        [
          [1, "x"],
          [2, "x"]
        ],
        [[2, "x"]]
      ],
      {
        pageSize: 1
      }
    )

    expect(sent[1]).toEqual([
      'SELECT * FROM (\nSELECT * FROM t\n) AS page WHERE (page."at", page."id") > (?, ?) ' +
        'ORDER BY page."at", page."id" LIMIT ?',
      "p",
      "x",
      1,
      2
    ])
  })

  it("quotes a column name", async () => {
    const { sent } = await walk('a"b', ['a"b'], [[]])

    expect((sent[0] as string[])[0]).toContain('ORDER BY page."a""b" LIMIT ?')
  })

  it.each<[string, string[], SqlValue, string]>([
    ["isn't in the result", ["other"], 1, 'key column "id" is not in the result'],
    ["is null", ["id"], null, 'key column "id" holds null; page by a column without'],
    [
      "was rounded",
      ["id"],
      2 ** 60,
      'key column "id" holds an integer beyond 2^53; set bigints on the client'
    ]
  ])("throws, before yielding the page, when a key %s", async (_name, columns, value, message) => {
    const { pages, error } = await walk("id", columns, [[[value], [5]]], { pageSize: 1 })

    expect(error).toBeInstanceOf(QueryError)
    expect((error as QueryError).message).toBe(message)
    expect(pages).toEqual([])
  })

  it("throws and sends nothing for an empty key or a bad pageSize", async () => {
    for (const { sent, error } of [
      await walk([], ["id"], []),
      await walk("id", ["id"], [], { pageSize: 0 })
    ]) {
      expect(error).toBeInstanceOf(QueryError)
      expect(sent).toEqual([])
    }
  })
})
