/**
 * Error hierarchy for rqlite client operations.
 *
 * All errors extend {@link RqliteError}. Each class's static `isError()` matches an instance or
 * any object carrying its `tag`, so it still works when two copies of this package are
 * installed and `instanceof` would fail. Client methods throw a {@link RqliteClientError},
 * whose `tag` narrows in a `switch`.
 *
 * @example
 * ```ts
 * if (RqliteError.isError(err)) {
 *   // err is RqliteError
 * }
 * if (ConnectionError.isError(err)) {
 *   // err is ConnectionError
 * }
 * ```
 */

const RQLITE_ERROR_TAG = "RqliteError" as const
const CONNECTION_ERROR_TAG = "ConnectionError" as const
const QUERY_ERROR_TAG = "QueryError" as const
const AUTHENTICATION_ERROR_TAG = "AuthenticationError" as const
const CONFIG_ERROR_TAG = "ConfigError" as const
const DUPLICATE_COLUMN_ERROR_TAG = "DuplicateColumnError" as const

/** Every tag an error from this package carries. */
export type RqliteErrorTag =
  | "RqliteError"
  | "ConnectionError"
  | "QueryError"
  | "AuthenticationError"
  | "ConfigError"
  | "DuplicateColumnError"

const ERROR_TAGS: ReadonlySet<unknown> = new Set<RqliteErrorTag>([
  RQLITE_ERROR_TAG,
  CONNECTION_ERROR_TAG,
  QUERY_ERROR_TAG,
  AUTHENTICATION_ERROR_TAG,
  CONFIG_ERROR_TAG,
  DUPLICATE_COLUMN_ERROR_TAG
])

/** The `tag` of an object, if it has one. */
function tagOf(value: unknown): unknown {
  return typeof value === "object" && value !== null ? (value as { tag?: unknown }).tag : undefined
}

/** Base error for all rqlite client errors. */
export class RqliteError extends Error {
  /** Discriminant tag for identifying error types without `instanceof`. */
  readonly tag: RqliteErrorTag = RQLITE_ERROR_TAG

  constructor(message: string, options?: ErrorOptions) {
    super(message, options)
    this.name = "RqliteError"
  }

  /** Type-narrowing check for any RqliteError: an instance, or an object with any of its tags. */
  static isError(value: unknown): value is RqliteError {
    return value instanceof RqliteError || ERROR_TAGS.has(tagOf(value))
  }
}

/** SQLite's primary result code for a constraint violation. */
const SQLITE_CONSTRAINT = 19

/** Why a request stopped without an answer. */
export type ConnectionStopReason = "timeout" | "aborted" | "destroyed"

/** Error connecting to the rqlite cluster. */
export class ConnectionError extends RqliteError {
  /** Discriminant tag — always `"ConnectionError"`. */
  override readonly tag = CONNECTION_ERROR_TAG

  /** The URL that was being connected to, if available. */
  readonly url: string | undefined

  /**
   * The start of a non-2xx response body, truncated, if the server sent one. Kept out of
   * `message`, which may be logged.
   */
  readonly body: string | undefined

  /** The HTTP status of a non-2xx response, if the server answered. */
  readonly status: number | undefined

  /**
   * Why the request stopped without an answer: its attempt timed out, the caller's signal aborted
   * it (the signal's reason is the `cause`), or the client was destroyed.
   */
  readonly reason: ConnectionStopReason | undefined

  /**
   * Whether the request was a write that may have been applied: it timed out, its connection
   * dropped, or its answer was an HTTP 5xx or couldn't be read. Check before sending it again.
   * `false` means it's safe to resend: it never reached a server, rqlite had no leader or refused
   * it, or the call only reads (`requestBatch` always counts as a write).
   */
  readonly outcomeUnknown: boolean

  constructor(
    message: string,
    options?: ErrorOptions & {
      url?: string
      body?: string
      status?: number
      reason?: ConnectionStopReason
      outcomeUnknown?: boolean
    }
  ) {
    super(message, options)
    this.name = "ConnectionError"
    this.url = options?.url
    this.body = options?.body
    this.status = options?.status
    this.reason = options?.reason
    this.outcomeUnknown = options?.outcomeUnknown ?? false
  }

  /** Type-narrowing check for ConnectionError: an instance, or an object with its tag. */
  static override isError(value: unknown): value is ConnectionError {
    return value instanceof ConnectionError || tagOf(value) === CONNECTION_ERROR_TAG
  }
}

/** Error rqlite reported for a query or execute operation. */
export class QueryError extends RqliteError {
  /** Discriminant tag — always `"QueryError"`. */
  override readonly tag = QUERY_ERROR_TAG

  /**
   * Whether the write may still have been applied. Set when rqlite fails a whole write request
   * (for example on a lost leadership), so the caller can't assume it did nothing.
   */
  readonly outcomeUnknown: boolean

  /** The 0-based index of the failing statement in a batch, when rqlite reported it per statement. */
  readonly statementIndex: number | undefined

  /** SQLite's primary result code (e.g. 19 for a constraint), when rqlite sent `error_v2`. */
  readonly code: number | undefined

  /** SQLite's extended result code (e.g. 2067 for a UNIQUE constraint), when rqlite sent it. */
  readonly extendedCode: number | undefined

  constructor(
    message: string,
    options?: ErrorOptions & {
      outcomeUnknown?: boolean
      statementIndex?: number
      code?: number
      extendedCode?: number
    }
  ) {
    super(message, options)
    this.name = "QueryError"
    this.outcomeUnknown = options?.outcomeUnknown ?? false
    this.statementIndex = options?.statementIndex
    this.code = options?.code
    this.extendedCode = options?.extendedCode
  }

  /**
   * Whether SQLite rejected the statement for a constraint: UNIQUE, PRIMARY KEY, NOT NULL, CHECK or
   * FOREIGN KEY. Reads the result code, so it needs rqlite's `error_v2`; otherwise it's false.
   * @returns true for SQLITE_CONSTRAINT and its extended codes
   */
  isConstraintViolation(): boolean {
    const primary =
      this.code ?? (this.extendedCode === undefined ? undefined : this.extendedCode & 0xff)
    return primary === SQLITE_CONSTRAINT
  }

  /** Type-narrowing check for QueryError: an instance, or an object with its tag. */
  static override isError(value: unknown): value is QueryError {
    return value instanceof QueryError || tagOf(value) === QUERY_ERROR_TAG
  }
}

/** What one statement of a failed batch led to: its result, or its error. */
export type StatementOutcome =
  | { readonly ok: true; readonly value: unknown }
  | { readonly ok: false; readonly error: QueryError }

/**
 * A batch in which at least one statement failed. Without a transaction, rqlite still applies the
 * other statements, so check `results` before retrying: resending the whole batch applies the
 * successful statements twice. Its tag stays `"QueryError"`, so `QueryError.isError` matches it.
 */
export class BatchError extends QueryError {
  /** The 0-based index of the first statement that failed. */
  readonly failedIndex: number

  /**
   * One outcome per statement, in order: the statement's result, or its error. In a transaction,
   * every statement is an error: the failing one's own, "rolled back" before it and "not run"
   * after it.
   */
  readonly results: StatementOutcome[]

  /** Whether the batch ran in a transaction, in which case rqlite applied none of it. */
  readonly transaction: boolean

  constructor(
    first: QueryError,
    failedIndex: number,
    results: StatementOutcome[],
    transaction: boolean
  ) {
    super(first.message, {
      cause: first,
      statementIndex: failedIndex,
      code: first.code,
      extendedCode: first.extendedCode,
      outcomeUnknown: first.outcomeUnknown
    })
    this.name = "BatchError"
    this.failedIndex = failedIndex
    this.results = results
    this.transaction = transaction
  }
}

/** Error when authentication fails against rqlite. */
export class AuthenticationError extends RqliteError {
  /** Discriminant tag — always `"AuthenticationError"`. */
  override readonly tag = AUTHENTICATION_ERROR_TAG

  constructor(message: string, options?: ErrorOptions) {
    super(message, options)
    this.name = "AuthenticationError"
  }

  /** Type-narrowing check for AuthenticationError: an instance, or an object with its tag. */
  static override isError(value: unknown): value is AuthenticationError {
    return value instanceof AuthenticationError || tagOf(value) === AUTHENTICATION_ERROR_TAG
  }
}

/** Error thrown when a client is constructed with an invalid configuration. */
export class ConfigError extends RqliteError {
  /** Discriminant tag — always `"ConfigError"`. */
  override readonly tag = CONFIG_ERROR_TAG

  constructor(message: string, options?: ErrorOptions) {
    super(message, options)
    this.name = "ConfigError"
  }

  /** Type-narrowing check for ConfigError: an instance, or an object with its tag. */
  static override isError(value: unknown): value is ConfigError {
    return value instanceof ConfigError || tagOf(value) === CONFIG_ERROR_TAG
  }
}

/**
 * Error thrown by `toRows` and `toRowsPaginated` when a result has two columns with the same name,
 * so a keyed row would silently keep only the last. Alias the columns in the SQL.
 */
export class DuplicateColumnError extends RqliteError {
  /** Discriminant tag — always `"DuplicateColumnError"`. */
  override readonly tag = DUPLICATE_COLUMN_ERROR_TAG

  /** Each column name that appears more than once. */
  readonly columns: string[]

  constructor(columns: string[], options?: ErrorOptions) {
    super(`duplicate column name ${columns.join(", ")} in result; alias it`, options)
    this.name = "DuplicateColumnError"
    this.columns = columns
  }

  /** Type-narrowing check for DuplicateColumnError: an instance, or an object with its tag. */
  static override isError(value: unknown): value is DuplicateColumnError {
    return value instanceof DuplicateColumnError || tagOf(value) === DUPLICATE_COLUMN_ERROR_TAG
  }
}

/** Every error a client method throws. Narrow it with `switch (error.tag)`. */
export type RqliteClientError = ConnectionError | AuthenticationError | QueryError
