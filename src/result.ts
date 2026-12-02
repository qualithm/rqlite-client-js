import { DuplicateColumnError } from "./errors.js"

/**
 * Discriminated union for operations that can fail.
 *
 * Use {@link ok} and {@link err} helpers to construct values.
 *
 * @example
 * ```ts
 * const success: Result<number, Error> = ok(42)
 * const failure: Result<number, Error> = err(new Error("failed"))
 *
 * if (success.ok) {
 *   console.log(success.value) // 42
 * } else {
 *   console.log(success.error)
 * }
 * ```
 */
export type Result<T, E> = Ok<T> | Err<E>

/** Successful result containing a value. */
export type Ok<T> = {
  /** Discriminant — always `true` for a successful result. */
  readonly ok: true
  /** The success value. */
  readonly value: T
}

/** Failed result containing an error. */
export type Err<E> = {
  /** Discriminant — always `false` for a failed result. */
  readonly ok: false
  /** The error value. */
  readonly error: E
}

/** Create a successful result. */
export function ok<T>(value: T): Ok<T> {
  return { ok: true, value }
}

/** Create a failed result. */
export function err<E>(error: E): Err<E> {
  return { ok: false, error }
}

/** Check whether a result is successful. */
export function isOk<T, E>(result: Result<T, E>): result is Ok<T> {
  return result.ok
}

/** Check whether a result is a failure. */
export function isErr<T, E>(result: Result<T, E>): result is Err<E> {
  return !result.ok
}

/**
 * What to do when a result has two columns with the same name, as an unaliased join gives:
 * - `"error"` (default): throw a {@link DuplicateColumnError} naming them
 * - `"suffix"`: keep the first under its name and name the others `name_2`, `name_3`, …
 * - `"last"`: keep only the last value, as a plain object assignment would
 */
export type DuplicateColumns = "error" | "suffix" | "last"

/** Options for {@link toRows} and {@link toRowsPaginated}. */
export type ToRowsOptions = {
  /** What to do with duplicate column names. Defaults to `"error"`. */
  onDuplicate?: DuplicateColumns
}

/**
 * The key each column gets in a row object, after handling duplicate names.
 * @param columns the result's column names
 * @param onDuplicate what to do with a duplicate
 * @returns one key per column
 * @throws {DuplicateColumnError} when a name repeats and `onDuplicate` is `"error"`
 */
function rowKeys(columns: string[], onDuplicate: DuplicateColumns): string[] {
  const seen = new Map<string, number>()
  for (const name of columns) {
    seen.set(name, (seen.get(name) ?? 0) + 1)
  }
  const duplicates = [...seen].filter(([, count]) => count > 1).map(([name]) => name)
  if (duplicates.length === 0 || onDuplicate === "last") {
    return columns
  }
  if (onDuplicate === "error") {
    throw new DuplicateColumnError(duplicates)
  }
  const taken = new Set(columns)
  const used = new Map<string, number>()
  return columns.map((name) => {
    const n = (used.get(name) ?? 0) + 1
    used.set(name, n)
    if (n === 1) {
      return name
    }
    let suffix = n
    while (taken.has(`${name}_${String(suffix)}`)) {
      suffix++
    }
    const key = `${name}_${String(suffix)}`
    taken.add(key)
    return key
  })
}

/**
 * Convert a {@link QueryResult} (array format) into an array of row objects.
 *
 * Each row is a `Record<string, SqlValue>` keyed by column name. Two columns with the same name
 * (`SELECT a.id, b.id`, or `SELECT *` over a join) throw by default: alias them in the SQL, or
 * pass `onDuplicate`.
 *
 * @param result the query result
 * @param options what to do with duplicate column names
 * @returns one object per row
 * @throws {DuplicateColumnError} when a column name repeats and `onDuplicate` is `"error"`
 *
 * @example
 * ```ts
 * const result = await client.query("SELECT id, name FROM users")
 * if (result.ok) {
 *   const rows = toRows(result.value)
 *   // [{ id: 1, name: "Alice" }, { id: 2, name: "Bob" }]
 * }
 * ```
 */
export function toRows<T extends Record<string, unknown> = Record<string, unknown>>(
  result: {
    columns: string[]
    values: unknown[][]
  },
  options?: ToRowsOptions
): T[] {
  const { values } = result
  const columns = rowKeys(result.columns, options?.onDuplicate ?? "error")
  return values.map((row) => {
    const obj: Record<string, unknown> = {}
    for (let i = 0; i < columns.length; i++) {
      // Column names come from the server: a plain assignment to "__proto__"
      // would set the row's prototype instead of adding the column.
      Object.defineProperty(obj, columns[i], {
        value: row[i],
        enumerable: true,
        writable: true,
        configurable: true
      })
    }
    return obj as T
  })
}

/**
 * Convert a paginated {@link QueryResult} page into an array of row objects.
 *
 * Returns a {@link PageResult} whose `rows` field is an array of
 * `Record<string, unknown>` objects keyed by column name. Duplicate column names are handled as
 * {@link toRows} does.
 *
 * @param page the page of query results
 * @param options what to do with duplicate column names
 * @returns the page with keyed rows
 * @throws {DuplicateColumnError} when a column name repeats and `onDuplicate` is `"error"`
 *
 * @example
 * ```ts
 * for await (const page of client.queryPaginated("SELECT id, name FROM users", [], { pageSize: 50 })) {
 *   const rowPage = toRowsPaginated(page)
 *   // rowPage.rows → [{ id: 1, name: "Alice" }, ...]
 *   // rowPage.hasMore, rowPage.offset, rowPage.pageSize
 * }
 * ```
 */
// T only names the row type, so callers get typed rows without a cast.
// eslint-disable-next-line @typescript-eslint/no-unnecessary-type-parameters
export function toRowsPaginated<T extends Record<string, unknown> = Record<string, unknown>>(
  page: {
    rows: { columns: string[]; values: unknown[][] }
    offset: number
    hasMore: boolean
    pageSize: number
  },
  options?: ToRowsOptions
): {
  /** Row objects keyed by column name. */
  rows: T[]
  /** The offset of this page (0-based). */
  offset: number
  /** Whether more pages are available after this one. */
  hasMore: boolean
  /** The page size used for this query. */
  pageSize: number
} {
  return {
    rows: toRows<T>(page.rows, options),
    offset: page.offset,
    hasMore: page.hasMore,
    pageSize: page.pageSize
  }
}
