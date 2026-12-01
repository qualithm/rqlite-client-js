/**
 * Error hierarchy for rqlite client operations.
 *
 * All errors extend {@link RqliteError}. Use the static `isError()` method
 * on each class for type narrowing without `instanceof`.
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

/** Base error for all rqlite client errors. */
export class RqliteError extends Error {
  /** Discriminant tag for identifying error types without `instanceof`. */
  readonly tag: string = RQLITE_ERROR_TAG

  constructor(message: string, options?: ErrorOptions) {
    super(message, options)
    this.name = "RqliteError"
  }

  /** Type-narrowing check for any RqliteError. */
  static isError(value: unknown): value is RqliteError {
    return value instanceof RqliteError
  }
}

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

  constructor(message: string, options?: ErrorOptions & { url?: string; body?: string }) {
    super(message, options)
    this.name = "ConnectionError"
    this.url = options?.url
    this.body = options?.body
  }

  /** Type-narrowing check for ConnectionError. */
  static override isError(value: unknown): value is ConnectionError {
    return value instanceof ConnectionError
  }
}

/** Error returned by rqlite for a query or execute operation. */
export class QueryError extends RqliteError {
  /** Discriminant tag — always `"QueryError"`. */
  override readonly tag = QUERY_ERROR_TAG

  /**
   * Whether the write may still have been applied. Set when rqlite fails a whole write request
   * (for example on a lost leadership), so the caller can't assume it did nothing.
   */
  readonly outcomeUnknown: boolean

  constructor(message: string, options?: ErrorOptions & { outcomeUnknown?: boolean }) {
    super(message, options)
    this.name = "QueryError"
    this.outcomeUnknown = options?.outcomeUnknown ?? false
  }

  /** Type-narrowing check for QueryError. */
  static override isError(value: unknown): value is QueryError {
    return value instanceof QueryError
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

  /** Type-narrowing check for AuthenticationError. */
  static override isError(value: unknown): value is AuthenticationError {
    return value instanceof AuthenticationError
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

  /** Type-narrowing check for ConfigError. */
  static override isError(value: unknown): value is ConfigError {
    return value instanceof ConfigError
  }
}
