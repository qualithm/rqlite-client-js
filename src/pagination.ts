/**
 * The SQL behind `queryPaginated`.
 */

import { QueryError } from "./errors.js"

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
 * Check a page size and starting offset before any request is sent.
 * @param pageSize rows per page
 * @param offset the first row
 * @throws {QueryError} when either is out of range
 */
export function checkPage(pageSize: number, offset: number): void {
  if (!Number.isSafeInteger(pageSize) || pageSize < 1) {
    throw new QueryError(`pageSize must be a whole number of 1 or more, got ${String(pageSize)}`)
  }
  if (!Number.isSafeInteger(offset) || offset < 0) {
    throw new QueryError(`offset must be a whole number of 0 or more, got ${String(offset)}`)
  }
}
