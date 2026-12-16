/**
 * The SQL behind `queryPaginated`.
 */

import { QueryError } from "./errors.js"
import type { SqlValue } from "./types.js"

/**
 * Wrap a read so clauses can follow it, whatever it ends with: a trailing `;`, a comment, a `LIMIT`
 * of its own or a `UNION`. SQLite keeps the inner order when the outer query gives none.
 * @param sql the caller's SQL
 * @returns a `SELECT` over it, with no clause yet
 */
export function selectFrom(sql: string): string {
  let end = sql.length
  // A loop, not a regex: one anchored at the end backtracks on a long run of spaces before it.
  while (end > 0 && /[;\s]/.test(sql[end - 1])) {
    end--
  }
  return `SELECT * FROM (\n${sql.slice(0, end)}\n)`
}

/**
 * Check pagination options before any request is sent.
 * @param pageSize rows per page
 * @param offset the first row
 * @param keys the key columns, for keyset pages
 * @throws {QueryError} when one is out of range
 */
export function checkPage(
  pageSize: number,
  offset: number,
  keys: readonly string[] | undefined
): void {
  if (keys?.length === 0) {
    throw new QueryError("key must name at least one column")
  }
  if (!Number.isSafeInteger(pageSize) || pageSize < 1) {
    throw new QueryError(`pageSize must be a whole number of 1 or more, got ${String(pageSize)}`)
  }
  if (!Number.isSafeInteger(offset) || offset < 0) {
    throw new QueryError(`offset must be a whole number of 0 or more, got ${String(offset)}`)
  }
}

/**
 * A read in keyset order, from its start or from just after a row's key.
 * @param sql the caller's SQL
 * @param keys the key columns, most significant first
 * @param after whether to start after a key, whose values bind next
 * @returns the SQL, whose last parameter is the row limit
 */
export function keysetSql(sql: string, keys: readonly string[], after: boolean): string {
  // Qualified, because SQLite reads an unknown bare "name" as a string instead of failing.
  const columns = keys.map((key) => `page."${key.replaceAll('"', '""')}"`)
  const list = columns.join(", ")
  const from = `${selectFrom(sql)} AS page`
  if (!after) {
    return `${from} ORDER BY ${list} LIMIT ?`
  }
  const where =
    columns.length === 1 ? `${list} > ?` : `(${list}) > (${columns.map(() => "?").join(", ")})`
  return `${from} WHERE ${where} ORDER BY ${list} LIMIT ?`
}

/**
 * The key of a page's last row, where the next page starts.
 * @param columns the result's columns
 * @param row the last row
 * @param keys the key columns
 * @returns the key's values
 * @throws {QueryError} when the result lacks a key column, or the value can't mark a place: NULL
 *   compares with nothing, and an integer rounded to a `number` is another row's key
 */
export function keyOf(
  columns: readonly string[],
  row: readonly SqlValue[],
  keys: readonly string[]
): SqlValue[] {
  return keys.map((key) => {
    const index = columns.indexOf(key)
    if (index === -1) {
      throw new QueryError(`key column ${JSON.stringify(key)} is not in the result`)
    }
    const value = row[index]
    if (value === null) {
      throw new QueryError(`key column ${JSON.stringify(key)} holds null; page by a column without`)
    }
    if (typeof value === "number" && Number.isInteger(value) && !Number.isSafeInteger(value)) {
      throw new QueryError(
        `key column ${JSON.stringify(key)} holds an integer beyond 2^53; set bigints on the client`
      )
    }
    return value
  })
}
