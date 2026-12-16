/**
 * HTTP client for rqlite.
 */

import {
  AuthenticationError,
  BatchError,
  ConfigError,
  ConnectionError,
  QueryError,
  type RqliteClientError
} from "./errors.js"
import { IllFormedStringError, parseLosslessJson, stringifyJson } from "./json.js"
import { checkPage, keyOf, keysetSql, selectFrom } from "./pagination.js"
import { PeerHealth } from "./peer-health.js"
import { err, ok, type Result } from "./result.js"
import { encodeStatements } from "./statements.js"
import type {
  AppliedExecuteOptions,
  CallOptions,
  ClusterNode,
  ExecuteOptions,
  ExecuteResult,
  FetchFunction,
  NodesOptions,
  PageResult,
  PaginationOptions,
  QueryOptions,
  QueryResult,
  QueuedExecuteOptions,
  QueuedResult,
  RawCallOptions,
  ReadOptions,
  ReadyOptions,
  ReadyResult,
  RequestBatchOptions,
  RequestResult,
  RqliteAuth,
  RqliteAuthProvider,
  RqliteClientLike,
  RqliteConfig,
  RqliteLogger,
  SqlParam,
  SqlValue,
  Statement
} from "./types.js"

// =============================================================================
// Internal Types
// =============================================================================

/** HTTP methods used by the rqlite API. */
type HttpMethod = "GET" | "POST"

/** One HTTP request to rqlite. */
type HttpCall = {
  method: HttpMethod
  path: string
  body?: unknown
  params?: Record<string, string>
  timeoutMs?: number
  signal?: AbortSignal
  /**
   * Whether a request that may have reached the server is safe to send again.
   * A write is not: once it may have been applied, only an error that proves
   * the request never left (connection refused, unresolved host) is retried.
   */
  idempotent?: boolean
  /** The nodes to try, in order; the client's peer list unless given. */
  peers?: readonly string[]
  /** Retries after the first attempt; the client's `maxRetries` unless given. */
  maxRetries?: number
  /** Whether to follow a leader redirect; the client's `followRedirects` unless given. */
  followRedirects?: boolean
  /** Whether a success may start a background `/nodes` refresh. */
  discovers?: boolean
}

/**
 * Turns a response into a call's result. A rejection means the transport failed while the body was
 * read, so it is retried like a failed `fetch`.
 */
type Interpret<T> = (
  response: Response,
  url: string,
  writes: boolean
) => Promise<Result<T, ClientError>>

/**
 * Whether a failed attempt may be sent again: `transient` counts against `maxRetries`, and `leader`
 * (the cluster has no leader yet, so nothing was applied) only against the retry budget.
 */
type Retry = "never" | "transient" | "leader"

/** Where and how one attempt of a call goes. */
type AttemptTarget = {
  url: string
  /** The peer-list node the call is on, which `url` leaves after a redirect. */
  peer: string
  auth: string | undefined
  body: string | undefined
  timeoutMs: number
  followRedirects: boolean
  reauthed: boolean
}

/** What one attempt of a call led to. */
type AttemptStep<T> =
  | { kind: "done"; result: Result<T, ClientError> }
  | { kind: "redirect"; url: string }
  | { kind: "reauthenticated"; header: string }
  | { kind: "failed"; error: ClientError; retry: Retry }

/** The client-wide defaults a read or write falls back to. */
type CallDefaults = Pick<RqliteConfig, "consistencyLevel" | "freshness" | "timings">

// =============================================================================
// RqliteClient
// =============================================================================

/** Default maximum number of retry attempts for transient failures. */
const DEFAULT_MAX_RETRIES = 3

/** Default largest response body read, in bytes. */
const DEFAULT_MAX_RESPONSE_BYTES = 64 * 1024 * 1024

/** Bytes of a non-2xx body kept on `ConnectionError.body`. */
const ERROR_BODY_BYTES = 256

/** Default maximum number of leader redirect attempts. */
const DEFAULT_MAX_REDIRECTS = 5
/** How often a long-lived client re-reads `/nodes`, unless the config says otherwise. */
const DEFAULT_DISCOVERY_REFRESH_MS = 60_000
/** The first wait before retrying a failed `/nodes` call; it doubles up to the refresh interval. */
const FAILED_DISCOVERY_BASE_MS = 1_000
/** The least time between two failover-triggered `/nodes` calls. */
const FAILOVER_DISCOVERY_GAP_MS = 1_000

/** Default base delay in milliseconds for exponential backoff. */
const DEFAULT_RETRY_BASE_DELAY = 100
/** The longest backoff, unless the base delay is longer. */
const MAX_RETRY_DELAY_MS = 1_000
/** The least a call may spend on retries by default: enough to outlast a leader election. */
const DEFAULT_RETRY_BUDGET_MS = 5_000

/** Logger used when the caller supplies none: drops every event. */
const NOOP_LOGGER: RqliteLogger = {
  warn: () => undefined
}

/** rqlite HTTP client with connection management and authentication. */
export class RqliteClient implements RqliteClientLike {
  private readonly scheme: "http" | "https"
  private readonly allowedSchemes: Set<string>
  private readonly staticAuthHeader: string | undefined
  private readonly authProvider: RqliteAuthProvider | undefined
  private readonly defaultTimeout: number
  private readonly maxResponseBytes: number
  private readonly defaults: CallDefaults
  private readonly peerFilter: RqliteConfig["peerFilter"]
  private readonly allowHexBlobStrings: boolean
  private readonly followRedirects: boolean
  private readonly maxRetries: number
  private readonly maxRedirects: number
  private readonly retryBaseDelayMs: number
  private readonly retryBudgetMs: number | undefined
  private readonly fetchFn: FetchFunction
  private readonly clientController: AbortController
  private readonly clusterDiscovery: boolean
  private readonly logger: RqliteLogger
  /** Decodes response bodies; `undefined` for the native `JSON.parse`. */
  private readonly parse: JsonParser | undefined
  /** Ordered list of known peer base URLs. The primary host is always first. */
  private peers: string[]
  private readonly peerHealth = new PeerHealth()
  /** The configured host and seeds, in order; kept in the peer list through every discovery. */
  private readonly seeds: string[]
  /**
   * Origin (`scheme://host:port`, default port written out) of every node a leader redirect may go
   * to: the seeds and every node a seed's `/nodes` reported.
   */
  private knownHosts: Set<string>
  private readonly redirectHosts: readonly string[]
  private readonly peerHosts: readonly string[] | undefined
  private _destroyed = false
  /** The running `/nodes` call, if any; at most one runs at a time. */
  private discoveryRun: Promise<boolean> | undefined
  /** When the last `/nodes` call started, in epoch milliseconds. */
  private lastDiscoveryAt = Number.NEGATIVE_INFINITY
  /** When the next scheduled `/nodes` call is due, in epoch milliseconds. */
  private nextDiscoveryAt = 0
  /** Discovery failures in a row, for backoff. */
  private discoveryFailures = 0
  private readonly discoveryRefreshMs: number
  /** Last header resolved from `authProvider`; discarded when the server rejects it. */
  private cachedAuthHeader: string | undefined
  private refreshInFlight: Promise<Result<string, AuthenticationError>> | undefined

  constructor(config: RqliteConfig) {
    validateConfig(config)
    this.scheme = config.tls === true ? "https" : "http"
    this.allowedSchemes = config.tls === true ? new Set(["https:"]) : new Set(["http:", "https:"])
    this.staticAuthHeader = config.auth ? encodeBasicAuth(config.auth) : undefined
    this.authProvider = config.authProvider
    this.defaultTimeout = config.timeoutMs ?? 10_000
    this.maxResponseBytes = config.maxResponseBytes ?? DEFAULT_MAX_RESPONSE_BYTES
    this.defaults = {
      consistencyLevel: config.consistencyLevel,
      freshness: config.freshness,
      timings: config.timings
    }
    this.peerFilter = config.peerFilter
    this.allowHexBlobStrings = config.allowHexBlobStrings ?? false
    this.followRedirects = config.followRedirects ?? true
    this.maxRetries = config.maxRetries ?? DEFAULT_MAX_RETRIES
    this.maxRedirects = config.maxRedirects ?? DEFAULT_MAX_REDIRECTS
    this.retryBaseDelayMs = config.retryBaseDelayMs ?? DEFAULT_RETRY_BASE_DELAY
    this.retryBudgetMs = config.retryBudgetMs
    this.fetchFn = config.fetch ?? globalThis.fetch
    this.clientController = new AbortController()
    this.clusterDiscovery = config.clusterDiscovery ?? true
    this.logger = config.logger ?? NOOP_LOGGER
    this.parse = config.bigints === true ? parseLosslessJson : undefined
    this.peers = buildPeerList(this.scheme, config.host, config.hosts, this.allowedSchemes)
    this.seeds = [...this.peers]
    this.knownHosts = new Set(this.peers.map(originOf))
    this.redirectHosts = config.redirectHosts ?? []
    this.peerHosts = config.peerHosts
    this.discoveryRefreshMs = config.discoveryRefreshMs ?? DEFAULT_DISCOVERY_REFRESH_MS
  }

  /** Whether this client has been destroyed. */
  get destroyed(): boolean {
    return this._destroyed
  }

  /**
   * Destroy the client, aborting all in-flight and future requests.
   *
   * Pending requests stop at once, without retrying, and return a `ConnectionError` "client is
   * destroyed"; new requests fail the same way immediately.
   */
  destroy(): void {
    this._destroyed = true
    this.clientController.abort()
  }

  /**
   * Send a GET request and parse the JSON response. Retried like any read.
   *
   * @param path - A path on the node, starting with a single `/`. An absolute or
   *   protocol-relative URL is refused with a `ConnectionError` and no request is
   *   sent, because the request carries the client's credentials.
   * @param params - Query parameters.
   * @param signal - Cancels the request.
   * @param options - The call's timeout, and whether it may be retried after it was sent.
   */
  async get<T>(
    path: string,
    params?: Record<string, string>,
    signal?: AbortSignal,
    options?: RawCallOptions
  ): Promise<Result<T, RqliteClientError>> {
    if (!isNodePath(path)) {
      return err(new ConnectionError("path is not relative to the node"))
    }
    return this.request<T>({ method: "GET", path, params, signal, ...options })
  }

  /**
   * Send a POST request with a JSON body and parse the response.
   *
   * Treated as a write: once it may have reached the server it isn't sent again, since a second send
   * could apply it twice. Pass `{ idempotent: true }` for a POST that is safe to repeat, such as one
   * to `/db/query`.
   *
   * @param path - A path on the node, starting with a single `/`. An absolute or
   *   protocol-relative URL is refused with a `ConnectionError` and no request is
   *   sent, because the request carries the client's credentials.
   * @param body - Sent as JSON.
   * @param params - Query parameters.
   * @param signal - Cancels the request.
   * @param options - The call's timeout, and whether it may be retried after it was sent.
   */
  async post<T>(
    path: string,
    body: unknown,
    params?: Record<string, string>,
    signal?: AbortSignal,
    options?: RawCallOptions
  ): Promise<Result<T, RqliteClientError>> {
    if (!isNodePath(path)) {
      return err(new ConnectionError("path is not relative to the node"))
    }
    return this.request<T>({
      method: "POST",
      path,
      body,
      params,
      signal,
      timeoutMs: options?.timeoutMs,
      idempotent: options?.idempotent ?? false
    })
  }

  /**
   * Execute a single SQL write statement.
   *
   * @example
   * ```ts
   * // Simple statement
   * const result = await client.execute("CREATE TABLE foo (id INTEGER PRIMARY KEY, name TEXT)")
   *
   * // Parameterised statement
   * const result = await client.execute("INSERT INTO foo VALUES(?, ?)", [1, "bar"])
   *
   * // Queued: returns once rqlite has accepted the write, before it is applied
   * const queued = await client.execute("INSERT INTO foo VALUES(?, ?)", [2, "baz"], { queue: true })
   * if (queued.ok) console.log(queued.value.sequenceNumber)
   * ```
   */
  async execute(
    sql: string,
    params: SqlParam[] | undefined,
    options: QueuedExecuteOptions
  ): Promise<Result<QueuedResult, RqliteClientError>>
  async execute(
    sql: string,
    params?: SqlParam[],
    options?: AppliedExecuteOptions
  ): Promise<Result<ExecuteResult, RqliteClientError>>
  async execute(
    sql: string,
    params?: SqlParam[],
    options?: ExecuteOptions
  ): Promise<Result<ExecuteResult | QueuedResult, RqliteClientError>>
  async execute(
    sql: string,
    params?: SqlParam[],
    options?: ExecuteOptions
  ): Promise<Result<ExecuteResult | QueuedResult, RqliteClientError>> {
    const statement: Statement = params !== undefined ? [sql, ...params] : [sql]
    const result = await this.executeBatch([statement], options)
    if (!result.ok) {
      return result
    }
    return ok(Array.isArray(result.value) ? result.value[0] : result.value)
  }

  /**
   * Execute multiple SQL write statements in a single request.
   *
   * @example
   * ```ts
   * const results = await client.executeBatch([
   *   ["INSERT INTO foo VALUES(?, ?)", 1, "bar"],
   *   ["INSERT INTO foo VALUES(?, ?)", 2, "baz"],
   * ], { transaction: true })
   * ```
   */
  async executeBatch(
    statements: Statement[],
    options: QueuedExecuteOptions
  ): Promise<Result<QueuedResult, RqliteClientError>>
  async executeBatch(
    statements: Statement[],
    options?: AppliedExecuteOptions
  ): Promise<Result<ExecuteResult[], RqliteClientError>>
  async executeBatch(
    statements: Statement[],
    options?: ExecuteOptions
  ): Promise<Result<ExecuteResult[] | QueuedResult, RqliteClientError>>
  async executeBatch(
    statements: Statement[],
    options?: ExecuteOptions
  ): Promise<Result<ExecuteResult[] | QueuedResult, RqliteClientError>> {
    const queued = options?.queue === true
    if (options?.wait === true && !queued) {
      return err(new QueryError("wait requires queue"))
    }
    if (queued && options.transaction === true) {
      return err(new QueryError("a queued write cannot be a transaction"))
    }
    const encoded = encodeStatements(statements, this.allowHexBlobStrings)
    if (!encoded.ok) {
      return encoded
    }
    const requestTimeout = options?.timeoutMs ?? this.defaultTimeout
    const call: HttpCall = {
      method: "POST",
      path: "/db/execute",
      body: encoded.value,
      params: withFormat(buildExecuteParams(options, requestTimeout), this.defaults),
      signal: options?.signal,
      timeoutMs: options?.timeoutMs,
      idempotent: false
    }
    if (queued) {
      return this.enqueue(call)
    }
    const result = await this.request<RqliteExecuteResponse>(call)
    return result.ok
      ? parseExecuteResponse(result.value, statements.length, options?.transaction === true)
      : result
  }

  /** Send a queued write, whose reply holds a sequence number and no results. */
  private async enqueue(call: HttpCall): Promise<Result<QueuedResult, ClientError>> {
    // The sequence number is a 64-bit integer, beyond what JSON.parse keeps exact.
    const result = await this.send<unknown>(
      { ...call, discovers: true },
      async (response, url, writes) =>
        handleResponse(response, url, writes, this.maxResponseBytes, parseLosslessJson)
    )
    if (result.ok) {
      return parseQueuedResponse(result.value)
    }
    // Only a write that waits for its flush is answered 408.
    return ConnectionError.isError(result.error) && result.error.status === 408
      ? err(
          new QueryError("queued write did not flush before the timeout", {
            outcomeUnknown: true,
            cause: result.error
          })
        )
      : result
  }

  /**
   * Execute a single SQL query (read).
   *
   * @example
   * ```ts
   * // Simple query
   * const result = await client.query("SELECT * FROM foo")
   *
   * // Parameterised query
   * const result = await client.query("SELECT * FROM foo WHERE id = ?", [1])
   *
   * // With consistency level
   * const result = await client.query("SELECT * FROM foo", undefined, { level: "linearizable" })
   * ```
   */
  async query(
    sql: string,
    params?: SqlParam[],
    options?: QueryOptions
  ): Promise<Result<QueryResult, RqliteClientError>> {
    const statement: Statement = params !== undefined ? [sql, ...params] : [sql]
    const result = await this.queryBatch([statement], options)
    if (!result.ok) {
      return result
    }
    if (result.value.length === 0) {
      return err(new ConnectionError("empty query response"))
    }
    return ok(result.value[0])
  }

  /**
   * Execute multiple SQL queries in a single request.
   *
   * @example
   * ```ts
   * const results = await client.queryBatch([
   *   ["SELECT * FROM foo WHERE id = ?", 1],
   *   ["SELECT COUNT(*) FROM foo"],
   * ])
   * ```
   */
  async queryBatch(
    statements: Statement[],
    options?: QueryOptions
  ): Promise<Result<QueryResult[], RqliteClientError>> {
    const encoded = encodeStatements(statements, this.allowHexBlobStrings)
    if (!encoded.ok) {
      return encoded
    }
    const queryParams = withFormat(readParams(options, this.defaults), this.defaults)
    const result = await this.request<RqliteQueryResponse>({
      method: "POST",
      path: "/db/query",
      body: encoded.value,
      params: queryParams,
      signal: options?.signal,
      timeoutMs: options?.timeoutMs
    })
    if (!result.ok) {
      return result
    }
    return parseQueryResponse(result.value, statements.length, false)
  }

  /**
   * Execute a paginated query, yielding one page at a time.
   *
   * The SQL runs as a subquery, so it may end in `;`, hold its own `LIMIT` (the pages stay within
   * it) or be a `UNION`. Each page fetches `pageSize + 1` rows; if the extra row is present,
   * `hasMore` is `true` and only `pageSize` rows are returned. Two result columns with the same name
   * come back as `id` and `id:1`: alias them in the SQL.
   *
   * - `mode: "keyset"` starts each page after the last key of the one before, so every page costs
   *   about `pageSize` rows when `key` is indexed. Use it for a large table. `key` sets the order: it
   *   must be unique and not NULL, and any `ORDER BY` in the SQL is ignored. A row written or removed
   *   meanwhile never shifts the others.
   * - `mode: "offset"` (the default) uses `LIMIT` and `OFFSET`, so the server steps over every
   *   earlier row again for each page: walking N rows scans about `N² / (2 × pageSize)`. Order by a
   *   unique key. Pages are separate reads, so a row written or removed meanwhile can make a later
   *   page skip or repeat rows.
   *
   * @throws {QueryError} From the first `next()`, before any request, when `pageSize` isn't a whole
   *   number of 1 or more, `offset` isn't one of 0 or more, or `key` is empty. Later, when `key`
   *   isn't in the result, or a value of it is NULL or an integer too large for a `number`.
   * @throws {RqliteError} The error of a page that fails, which ends the iteration.
   *
   * @example
   * ```ts
   * for await (const page of client.queryPaginated(
   *   "SELECT * FROM large_table",
   *   [],
   *   { mode: "keyset", key: "id", pageSize: 100 }
   * )) {
   *   console.log(page.rows.values.length, page.hasMore)
   * }
   * ```
   */
  async *queryPaginated(
    sql: string,
    params?: SqlParam[],
    options?: PaginationOptions & QueryOptions
  ): AsyncGenerator<PageResult<QueryResult>, void, undefined> {
    const pageSize = options?.pageSize ?? 100
    const keys = options?.mode === "keyset" ? [options.key].flat() : undefined
    let offset = options?.mode === "keyset" ? 0 : (options?.offset ?? 0)
    checkPage(pageSize, offset, keys)

    let after: SqlValue[] | undefined
    let hasMore = true

    while (hasMore) {
      const result = await this.query(
        keys === undefined
          ? `${selectFrom(sql)} LIMIT ? OFFSET ?`
          : keysetSql(sql, keys, after !== undefined),
        keys === undefined
          ? [...(params ?? []), pageSize + 1, offset]
          : [...(params ?? []), ...(after ?? []), pageSize + 1],
        options
      )
      // A generator has no result to return its error in, so a failed page throws it.
      if (!result.ok) {
        throw result.error
      }

      const { columns, types, values: fetched, time } = result.value
      hasMore = fetched.length > pageSize
      const values = hasMore ? fetched.slice(0, pageSize) : fetched
      // Before the yield, so a key that can't be paged by fails while its page is still unread.
      if (keys !== undefined && hasMore) {
        after = keyOf(columns, values[values.length - 1], keys)
      }

      yield { rows: { columns, types, values, time }, offset, hasMore, pageSize }
      offset += pageSize
    }
  }

  /**
   * Execute mixed read/write SQL statements in a single HTTP call.
   *
   * Uses the rqlite `/db/request` endpoint which accepts both SELECT and
   * write statements. Each result is tagged by what rqlite answered: `type: "query"` for a
   * statement that returned columns, whatever its SQL (a `SELECT`, a CTE, a `PRAGMA`, a write with
   * `RETURNING`), and `type: "execute"` for one that didn't.
   *
   * @example
   * ```ts
   * const results = await client.requestBatch([
   *   ["INSERT INTO foo VALUES(?, ?)", 1, "bar"],
   *   ["SELECT * FROM foo"],
   * ], { transaction: true })
   *
   * if (results.ok) {
   *   for (const r of results.value) {
   *     if (r.type === "execute") console.log(r.rowsAffected)
   *     if (r.type === "query") console.log(r.columns, r.values)
   *   }
   * }
   * ```
   */
  async requestBatch(
    statements: Statement[],
    options?: RequestBatchOptions
  ): Promise<Result<RequestResult[], RqliteClientError>> {
    const encoded = encodeStatements(statements, this.allowHexBlobStrings)
    if (!encoded.ok) {
      return encoded
    }
    const params = withFormat(buildRequestParams(options, this.defaults), this.defaults)
    const result = await this.request<RqliteRequestResponse>({
      method: "POST",
      path: "/db/request",
      body: encoded.value,
      params,
      signal: options?.signal,
      timeoutMs: options?.timeoutMs,
      // A unified request may carry writes.
      idempotent: false
    })
    if (!result.ok) {
      return result
    }
    return parseRequestResponse(result.value, statements.length, options?.transaction === true)
  }

  /**
   * Get the status of the connected rqlite node.
   *
   * Returns the full status object from the `/status` endpoint. The structure
   * varies by rqlite version; fields are not strictly typed.
   *
   * @example
   * ```ts
   * const result = await client.status()
   * if (result.ok) console.log(result.value)
   * ```
   */
  async status(): Promise<Result<Record<string, unknown>, RqliteClientError>> {
    return this.get<Record<string, unknown>>("/status")
  }

  /**
   * Get the rqlite server version string.
   *
   * Extracts the `build.version` field from the `/status` endpoint.
   * Returns `undefined` if the version field is not present.
   *
   * @example
   * ```ts
   * const result = await client.serverVersion()
   * if (result.ok) console.log(result.value) // "v9.4.5"
   * ```
   */
  async serverVersion(): Promise<Result<string | undefined, RqliteClientError>> {
    const result = await this.status()
    if (!result.ok) {
      return result
    }
    const { build } = result.value
    if (typeof build === "object" && build !== null && "version" in build) {
      const { version } = build as Record<string, unknown>
      return ok(typeof version === "string" ? version : undefined)
    }
    return ok(undefined)
  }

  /**
   * Check if the configured node (`host`) is ready to accept requests.
   *
   * Asks that node alone, once: it never moves to another peer, retries or follows a redirect, so
   * the answer is always about `host`. Bound it with `timeoutMs`. To ask about another node, build
   * a client for it; to see every node, use `nodes()`.
   *
   * Calls the `/readyz` endpoint which returns HTTP 200 if the node is ready,
   * or HTTP 503 if not; any other status is an error. The `noleader` query parameter allows checking readiness
   * without requiring a leader.
   *
   * @example
   * ```ts
   * const result = await client.ready()
   * if (result.ok && result.value.ready) {
   *   console.log(result.value.url, "is ready")
   * }
   * ```
   */
  async ready(options?: ReadyOptions): Promise<Result<ReadyResult, RqliteClientError>> {
    const params: Record<string, string> = {}
    if (options?.noleader === true) {
      params.noleader = ""
    }
    const result = await this.sendToHost("/readyz", params, options, this.readReadiness)
    return result.ok ? ok({ ...result.value, url: this.seeds[0] }) : result
  }

  /**
   * Check if the configured node (`host`) is the cluster's leader.
   *
   * Reads that node's Raft state from its `/status`, once, with no failover or redirect, as
   * `ready()` does. Leadership can move right after the answer, so don't route writes on it: rqlite
   * forwards a write from any node. To find the leader, use `nodes()`.
   *
   * @example
   * ```ts
   * const result = await client.isLeader()
   * if (result.ok) console.log(result.value) // true on the leader
   * ```
   */
  async isLeader(options?: CallOptions): Promise<Result<boolean, RqliteClientError>> {
    const result = await this.sendToHost<unknown>("/status", {}, options, this.readJsonBody)
    if (!result.ok) {
      return result
    }
    const store = isRecord(result.value) ? result.value.store : undefined
    const raft = isRecord(store) ? store.raft : undefined
    const state = isRecord(raft) ? raft.state : undefined
    return typeof state === "string"
      ? ok(state === "Leader")
      : err(new ConnectionError("no raft state in status response", { url: this.seeds[0] }))
  }

  /** GET a path from the configured host alone: one attempt, no failover, no redirect. */
  private async sendToHost<T>(
    path: string,
    params: Record<string, string>,
    options: CallOptions | undefined,
    interpret: Interpret<T>
  ): Promise<Result<T, ClientError>> {
    return this.send(
      {
        method: "GET",
        path,
        params,
        peers: [this.seeds[0]],
        maxRetries: 0,
        followRedirects: false,
        timeoutMs: options?.timeoutMs,
        signal: options?.signal
      },
      interpret
    )
  }

  /**
   * List the cluster's voting nodes, or every node with `nonvoters: true`.
   *
   * Calls the `/nodes` endpoint and returns each node's leader status, reachability and, for a
   * node that can't be reached, the error. Such a node may have no `apiAddr`.
   *
   * The answering node probes every other node first, each for at most `probeTimeoutMs` (by default
   * four fifths of the call's timeout), so a node that hangs is reported as unreachable before the
   * call itself times out.
   *
   * @example
   * ```ts
   * const result = await client.nodes()
   * if (result.ok) {
   *   for (const node of result.value) {
   *     console.log(node.id, node.leader ? "(leader)" : "")
   *   }
   * }
   * ```
   */
  async nodes(options?: NodesOptions): Promise<Result<ClusterNode[], RqliteClientError>> {
    const timeoutMs = options?.timeoutMs ?? this.defaultTimeout
    const params = nodesParams(options?.probeTimeoutMs ?? serverTimeoutMs(timeoutMs))
    if (options?.nonvoters === true) {
      params.nonvoters = ""
    }
    const result = await this.request<RqliteNodesResponse>({
      method: "GET",
      path: "/nodes",
      params,
      timeoutMs,
      signal: options?.signal
    })
    if (!result.ok) {
      return result
    }
    const nodes = parseNodesResponse(result.value)
    return nodes === undefined ? err(new ConnectionError("malformed nodes response")) : ok(nodes)
  }

  /**
   * Start a background `/nodes` refresh from the node that just answered, when one is due: on the
   * first success, every `discoveryRefreshMs` after that, sooner after a failed refresh (with
   * backoff), and right after a request had to fail over to another peer. Following a leader
   * redirect is not a failover.
   * @param peer the peer-list node that served the request, never a redirect target
   * @param failedOver whether the request had to move past the primary to another peer
   */
  private maybeDiscover(peer: string, failedOver: boolean): void {
    if (!this.clusterDiscovery || this.discoveryRun !== undefined || this._destroyed) {
      return
    }
    const now = Date.now()
    const due =
      now >= this.nextDiscoveryAt ||
      (failedOver && now - this.lastDiscoveryAt >= FAILOVER_DISCOVERY_GAP_MS)
    if (!due) {
      return
    }
    this.startDiscovery(peer).catch(() => undefined)
  }

  /**
   * Run one `/nodes` call against `peer` and schedule the next. Discovery is best effort: any
   * failure keeps the current peer list.
   * @param peer the peer-list node to ask
   * @returns whether the peers were adopted
   */
  private async startDiscovery(peer: string): Promise<boolean> {
    this.lastDiscoveryAt = Date.now()
    const run = this.discoverFrom(peer)
      .catch(() => false)
      .then((adopted) => {
        if (adopted) {
          this.discoveryFailures = 0
          this.nextDiscoveryAt = Date.now() + this.discoveryRefreshMs
        } else {
          this.discoveryFailures++
          const backoff = FAILED_DISCOVERY_BASE_MS * 2 ** (this.discoveryFailures - 1)
          this.nextDiscoveryAt = Date.now() + Math.min(backoff, this.discoveryRefreshMs)
        }
        return adopted
      })
      .finally(() => {
        this.discoveryRun = undefined
      })
    this.discoveryRun = run
    return run
  }

  /**
   * Read `/nodes` from a seed: the one that served the request, or after a failover each seed in
   * order. Only when no seed answers does the serving peer's answer count, and then it can only
   * drop or reorder nodes the client already knows.
   * @param peer the peer-list node that served the request
   * @returns whether a peer list was adopted
   */
  private async discoverFrom(peer: string): Promise<boolean> {
    const isSeed = this.seeds.includes(peer)
    for (const seed of isSeed ? [peer] : this.seeds) {
      if (await this.discoverPeers(seed, true).catch(() => false)) {
        return true
      }
    }
    return !isSeed && (await this.discoverPeers(peer, false).catch(() => false))
  }

  /**
   * Re-read `/nodes` before refusing a redirect to a host the client doesn't know yet, as on a
   * first write before discovery has run. Joins a call already running, and runs a new one at most
   * once a second and not before a failed one's backoff ends.
   * @param peer the peer-list node whose request was redirected
   */
  private async rediscover(peer: string): Promise<void> {
    if (!this.clusterDiscovery) {
      return
    }
    if (this.discoveryRun !== undefined) {
      await this.discoveryRun
      return
    }
    const now = Date.now()
    const backingOff = this.discoveryFailures > 0 && now < this.nextDiscoveryAt
    if (backingOff || now - this.lastDiscoveryAt < FAILOVER_DISCOVERY_GAP_MS) {
      return
    }
    await this.startDiscovery(peer)
  }

  /**
   * Whether a redirect may go to `url`: a peer, a discovered node, or a `redirectHosts` match.
   * @param url the redirect target
   * @returns true when the target is known
   */
  private isKnownHost(url: URL): boolean {
    return this.knownHosts.has(originOf(url.href)) || matchesHost(url, this.redirectHosts)
  }

  /**
   * Whether a discovered or filtered peer passes the `peerHosts` policy.
   * @param baseUrl the peer's base URL
   * @returns true when no policy is set or the peer matches it
   */
  private allowsPeerHost(baseUrl: string): boolean {
    return this.peerHosts === undefined || matchesHost(new URL(baseUrl), this.peerHosts)
  }

  /**
   * Read `/nodes` from `peer` and adopt its reachable API addresses as peers. Credentials come
   * through the auth provider, like any request, and a 401 re-authenticates once.
   * @param peer a node in the peer list, never a redirect target
   * @param trusted whether `peer` is a seed, whose answer may add nodes
   */
  private async discoverPeers(peer: string, trusted: boolean): Promise<boolean> {
    const nodes = await this.send<unknown>(
      {
        method: "GET",
        path: "/nodes",
        params: nodesParams(serverTimeoutMs(this.defaultTimeout)),
        peers: [peer],
        maxRetries: 0,
        followRedirects: false
      },
      async (response, url) => {
        if (response.ok) {
          return this.readJsonBody(response, url, false)
        }
        await discard(response)
        return err(new ConnectionError("discovery failed", { url, status: response.status }))
      }
    )
    return nodes.ok && this.adoptPeers(nodes.value, trusted)
  }

  /**
   * Set the peer list to the primary, then the reachable nodes in a `/nodes` body (ordered by
   * `peerFilter` when set), then any configured seeds not already listed. Every node that passes
   * the scheme and `peerHosts` policy, reachable or filtered out or not, becomes a redirect target.
   * An answer from a peer that isn't a seed only keeps nodes the client already knows.
   * @param body the parsed `/nodes` body
   * @param trusted whether the answer came from a seed
   * @returns false when the body is malformed, which leaves the peers as they are
   */
  private adoptPeers(body: unknown, trusted: boolean): boolean {
    const nodes = parseNodesResponse(body)
    if (nodes === undefined) {
      return false
    }
    const known: string[] = []
    const discovered: string[] = []
    const insecure: string[] = []
    const offHost: string[] = []
    for (const node of nodes) {
      if (node.apiAddr === undefined || node.apiAddr.length === 0) {
        continue
      }
      const url = normaliseBaseUrl(node.apiAddr, this.scheme)
      const skipped = !hasAllowedScheme(url, this.allowedSchemes)
        ? insecure
        : !this.allowsPeerHost(url)
          ? offHost
          : undefined
      if (!trusted && !this.isKnownHost(new URL(url))) {
        continue
      }
      if (skipped !== undefined) {
        if (node.reachable) {
          skipped.push(url)
        }
        continue
      }
      known.push(url)
      if (node.reachable) {
        discovered.push(url)
      }
    }
    if (insecure.length > 0) {
      this.logger.warn("peer_skipped_insecure_scheme", { peers: insecure })
    }
    if (offHost.length > 0) {
      this.logger.warn("peer_skipped_host", { peers: offHost })
    }
    const ordered = this.filterPeers(discovered)
    const merged = [this.seeds[0]]
    for (const url of [...ordered, ...this.seeds]) {
      if (!merged.includes(url)) {
        merged.push(url)
      }
    }
    this.peers = merged
    this.peerHealth.keep(merged)
    if (trusted) {
      this.knownHosts = new Set([...merged, ...known].map(originOf))
    }
    return true
  }

  /**
   * Apply `peerFilter` to discovered peers, keeping only entries that parse as a base URL the
   * client allows (so a filter can't add a plaintext peer to a tls client, or one outside
   * `peerHosts`). A filter that throws
   * leaves the discovered peers as they were.
   * @param discovered the reachable, allowed peers `/nodes` reported
   * @returns the peers to rotate through after the primary, in order
   */
  private filterPeers(discovered: string[]): string[] {
    const filter = this.peerFilter
    if (filter === undefined) {
      return discovered
    }
    let returned: unknown
    try {
      returned = filter([...discovered])
    } catch (error) {
      this.logger.warn("peer_filter_failed", { error })
      return discovered
    }
    if (!Array.isArray(returned)) {
      this.logger.warn("peer_filter_failed", { error: "peerFilter did not return an array" })
      return discovered
    }
    const kept: string[] = []
    const rejected: unknown[] = []
    for (const peer of returned) {
      const url = typeof peer === "string" ? parseBaseUrl(peer) : undefined
      if (
        url !== undefined &&
        hasAllowedScheme(url, this.allowedSchemes) &&
        this.allowsPeerHost(url)
      ) {
        kept.push(url)
      } else {
        rejected.push(peer)
      }
    }
    if (rejected.length > 0) {
      this.logger.warn("peer_filter_rejected", { peers: rejected })
    }
    return kept
  }

  /**
   * The error for a request the client or its caller stopped, or undefined when neither did.
   * @param url the URL of the attempt
   * @param signal the caller's signal
   * @param outcomeUnknown whether a write it stopped may have been applied
   * @returns a ConnectionError with reason `destroyed` or `aborted`
   */
  private stopped(
    url: string,
    signal: AbortSignal | undefined,
    outcomeUnknown = false
  ): ConnectionError | undefined {
    if (this._destroyed || this.clientController.signal.aborted) {
      return new ConnectionError("client is destroyed", {
        url,
        reason: "destroyed",
        outcomeUnknown
      })
    }
    if (signal?.aborted === true) {
      return new ConnectionError("request aborted", {
        url,
        reason: "aborted",
        cause: signal.reason,
        outcomeUnknown
      })
    }
    return undefined
  }

  /** Resolve the `Authorization` header, reusing the cached provider result when present. */
  private async authorization(
    provider: RqliteAuthProvider
  ): Promise<Result<string, AuthenticationError>> {
    return this.cachedAuthHeader === undefined
      ? this.refreshAuthorization(provider)
      : ok(this.cachedAuthHeader)
  }

  /**
   * Discard the cached credential and resolve a fresh one, unless a sibling already has: a 401 for
   * a header that is no longer the cached one returns the cached one and leaves it in place.
   * Concurrent callers share a single provider invocation. A provider that fails is reported as an
   * `AuthenticationError`, never as a transport failure to retry.
   * @param provider the credential provider
   * @param rejected the header the server refused, if any
   */
  private async refreshAuthorization(
    provider: RqliteAuthProvider,
    rejected?: string
  ): Promise<Result<string, AuthenticationError>> {
    if (this.cachedAuthHeader !== undefined && this.cachedAuthHeader !== rejected) {
      return ok(this.cachedAuthHeader)
    }
    this.cachedAuthHeader = undefined
    this.refreshInFlight ??= this.resolveFromProvider(provider).finally(() => {
      this.refreshInFlight = undefined
    })
    return this.refreshInFlight
  }

  private async resolveFromProvider(
    provider: RqliteAuthProvider
  ): Promise<Result<string, AuthenticationError>> {
    try {
      const header = encodeBasicAuth(await provider())
      this.cachedAuthHeader = header
      return ok(header)
    } catch (error) {
      return err(new AuthenticationError("credential provider failed", { cause: error }))
    }
  }

  /**
   * Re-resolve credentials after a rejected response.
   * Returns `undefined` when the response does not warrant a retry.
   * @param status the response's HTTP status
   * @param reauthed whether the call already re-authenticated once
   * @param rejected the header the rejected request sent
   */
  private async maybeReauth(
    status: number,
    reauthed: boolean,
    rejected: string | undefined
  ): Promise<Result<string, AuthenticationError> | undefined> {
    const provider = this.authProvider
    if (status !== 401 || reauthed || provider === undefined) {
      return undefined
    }
    return this.refreshAuthorization(provider, rejected)
  }

  private requestHeaders(auth: string | undefined, json: boolean): Record<string, string> {
    const headers: Record<string, string> = {}
    if (auth !== undefined) {
      headers.Authorization = auth
    }
    if (json) {
      headers["Content-Type"] = "application/json"
    }
    return headers
  }

  /**
   * Check for a redirect response and validate the Location header: its scheme, and that its host
   * is a known node (re-reading `/nodes` once when it isn't). A redirect's body is discarded.
   * Returns `ok(url)` for a valid redirect, `err(...)` for a disallowed one,
   * or `undefined` if not a redirect.
   * @param response the response to check
   * @param peer the peer-list node the request started on
   */
  private async maybeRedirect(
    response: Response,
    peer: string
  ): Promise<Result<string, ClientError> | undefined> {
    if (response.status !== 301 && response.status !== 307) {
      return undefined
    }
    const location = response.headers.get("Location")
    if (location === null) {
      return undefined
    }
    await discard(response)
    const validated = validateRedirectUrl(location, this.allowedSchemes)
    if (validated === undefined) {
      return err(new ConnectionError("redirect to disallowed URL", { url: location }))
    }
    const target = new URL(validated)
    if (!this.isKnownHost(target)) {
      await this.rediscover(peer)
      if (!this.isKnownHost(target)) {
        return err(new ConnectionError("redirect to unknown host", { url: location }))
      }
    }
    return ok(validated)
  }

  /** Send a data request and decode its JSON body. */
  private async request<T>(call: HttpCall): Promise<Result<T, ClientError>> {
    return this.send<T>({ ...call, discovers: true }, this.readJsonBody)
  }

  /** Interpret a response as JSON, or as the failure its status reports. */
  private readonly readJsonBody = async <T>(
    response: Response,
    url: string,
    writes: boolean
  ): Promise<Result<T, ClientError>> =>
    handleResponse<T>(response, url, writes, this.maxResponseBytes, this.parse)

  /** Interpret a `/readyz` response: 200 is ready, 503 is not ready, and anything else failed. */
  private readonly readReadiness = async (
    response: Response,
    url: string
  ): Promise<Result<Omit<ReadyResult, "url">, ClientError>> => {
    if (response.status !== 200 && response.status !== 503) {
      return err(await statusError(response, url, false))
    }
    await discard(response)
    return ok({ ready: response.status === 200 })
  }

  /**
   * Send one HTTP call: the only place that picks peers, retries with backoff, bounds attempts,
   * links abort signals, follows leader redirects and re-authenticates.
   * @param call the request, and any limits on how it is sent
   * @param interpret turns the final response into the call's result
   * @returns the interpreted result, or the last failure
   */
  private async send<T>(call: HttpCall, interpret: Interpret<T>): Promise<Result<T, ClientError>> {
    if (this._destroyed) {
      return err(new ConnectionError("client is destroyed", { reason: "destroyed" }))
    }

    const plan = new RetryPlan(
      call.maxRetries ?? this.maxRetries,
      this.retryBaseDelayMs,
      call.timeoutMs ?? this.defaultTimeout,
      this.retryBudgetMs
    )

    // Static credentials resolve without awaiting, so the first fetch starts in the caller's tick.
    const provider = this.authProvider
    const resolved =
      provider === undefined ? ok(this.staticAuthHeader) : await this.authorization(provider)
    if (!resolved.ok) {
      return resolved
    }
    let auth = resolved.value

    const encoded = encodeBody(call.body)
    if (!encoded.ok) {
      return encoded
    }

    // Try each peer in order, healthy ones first, moving to the next after each failure.
    const peers = call.peers ?? this.peerHealth.order(this.peers)
    let peerIndex = 0
    let redirects = 0
    // A redirect target may point outside the peer list — track it separately.
    let redirectUrl: string | undefined
    let reauthed = false

    for (;;) {
      const peer = peers[peerIndex]
      const url = buildUrl(redirectUrl ?? peer, call.path, call.params)
      // Read per attempt, so a retry sends the credential a sibling request refreshed meanwhile.
      auth = this.cachedAuthHeader ?? auth
      const step = await this.attempt(call, interpret, {
        url,
        peer,
        auth,
        body: encoded.value,
        timeoutMs: plan.attemptTimeoutMs(),
        followRedirects: call.followRedirects ?? this.followRedirects,
        reauthed
      })

      this.recordHealth(call, peer, redirectUrl, step)

      if (step.kind === "redirect") {
        if (++redirects > this.maxRedirects) {
          return err(
            new ConnectionError(`too many redirects: ${String(redirects)}, last to ${step.url}`, {
              url: step.url
            })
          )
        }
        redirectUrl = step.url
        continue
      }
      if (step.kind === "reauthenticated") {
        reauthed = true
        auth = step.header
        continue
      }
      if (step.kind === "done") {
        // On success, refresh the peer list in the background when it's due.
        if (step.result.ok && call.discovers === true) {
          this.maybeDiscover(peer, peerIndex > 0)
        }
        return step.result
      }

      const stop = await this.backOff(call, url, plan.next(step.retry), step.error)
      if (stop !== undefined) {
        return err(stop)
      }
      redirectUrl = undefined
      peerIndex = (peerIndex + 1) % peers.length
    }
  }

  /**
   * Wait before a call's next attempt.
   * @param call the call
   * @param url the URL of the failed attempt
   * @param delayMs how long to wait, or undefined to give up
   * @param error the attempt's failure
   * @returns the error to give up with, or undefined to go on
   */
  private async backOff(
    call: HttpCall,
    url: string,
    delayMs: number | undefined,
    error: ClientError
  ): Promise<ClientError | undefined> {
    if (delayMs === undefined) {
      return error
    }
    return (await sleep(delayMs, this.clientController.signal, call.signal))
      ? undefined
      : (this.stopped(url, call.signal) ?? error)
  }

  /**
   * Record what an attempt says about the node it went to. Any answer, an HTTP error included, shows
   * the node is up; a timeout or a failed connection shows it isn't; a cancelled attempt says
   * nothing. A call that picks its own peers (a readiness check, discovery) doesn't count, since its
   * timeout may be far shorter.
   * @param call the call
   * @param peer the peer the call is on
   * @param redirectUrl where the attempt went instead, after a redirect
   * @param step what the attempt led to
   */
  private recordHealth(
    call: HttpCall,
    peer: string,
    redirectUrl: string | undefined,
    step: AttemptStep<unknown>
  ): void {
    const node =
      redirectUrl === undefined
        ? peer
        : this.peers.find((known) => originOf(known) === originOf(redirectUrl))
    if (call.peers !== undefined || node === undefined) {
      return
    }
    const error = step.kind === "failed" ? step.error : undefined
    if (!ConnectionError.isError(error) || error.status !== undefined) {
      this.peerHealth.answered(node)
    } else if (error.reason === undefined || error.reason === "timeout") {
      this.peerHealth.failed(node)
    }
  }

  /**
   * Send a call once, to one URL, and say what to do next.
   * @param call the call
   * @param interpret turns a final response into the call's result
   * @param target where and how this attempt goes
   * @returns the call's result, a redirect or fresh credential to try again with, or a failure and
   *   whether it may be retried
   */
  private async attempt<T>(
    call: HttpCall,
    interpret: Interpret<T>,
    target: AttemptTarget
  ): Promise<AttemptStep<T>> {
    const { url } = target
    const controller = new AbortController()
    const timeoutId = setTimeout(() => {
      controller.abort()
    }, target.timeoutMs)
    const cleanup = linkSignals(controller, this.clientController.signal, call.signal)

    try {
      const response = await this.fetchFn(url, {
        method: call.method,
        headers: this.requestHeaders(target.auth, call.body !== undefined),
        body: target.body,
        signal: controller.signal,
        redirect: "manual"
      })

      // Handle leader redirects (301/307)
      const redirect = target.followRedirects
        ? await this.maybeRedirect(response, target.peer)
        : undefined
      if (redirect !== undefined) {
        return redirect.ok
          ? { kind: "redirect", url: redirect.value }
          : { kind: "done", result: redirect }
      }

      // A rotated credential is adopted here: re-resolve once and replay the request.
      const refreshed = await this.maybeReauth(response.status, target.reauthed, target.auth)
      if (refreshed !== undefined) {
        await discard(response)
        return refreshed.ok
          ? { kind: "reauthenticated", header: refreshed.value }
          : { kind: "done", result: refreshed }
      }

      const result = await interpret(response, url, !isIdempotent(call))
      const retry = result.ok ? "never" : retryAfterStatus(call, result.error)
      return result.ok || retry === "never"
        ? { kind: "done", result }
        : { kind: "failed", error: result.error, retry }
    } catch (error) {
      const outcomeUnknown = !isIdempotent(call) && !neverSent(error)
      const stopped = this.stopped(url, call.signal, outcomeUnknown)
      if (stopped !== undefined) {
        return { kind: "failed", error: stopped, retry: "never" }
      }
      return {
        kind: "failed",
        // Only the attempt's own timer is left to have aborted it.
        error: mapFetchError(error, url, controller.signal.aborted, outcomeUnknown),
        // A write that may have reached the server is never sent again: a timed-out write can
        // already be applied, and a second send applies it twice.
        retry: outcomeUnknown ? "never" : "transient"
      }
    } finally {
      clearTimeout(timeoutId)
      cleanup()
    }
  }
}

// =============================================================================
// Factory
// =============================================================================

/**
 * Create a new rqlite client.
 *
 * @throws {ConfigError} When `tls` is `true` and a seed in `hosts` has an `http://` scheme.
 */
export function createRqliteClient(config: RqliteConfig): RqliteClient {
  return new RqliteClient(config)
}

// =============================================================================
// Internal Helpers
// =============================================================================

type ClientError = RqliteClientError

const PATH_CHECK_ORIGIN = "http://node.invalid"

/**
 * Whether `path` stays on the node it is sent to. `new URL` lets an absolute URL,
 * `//host` or `/\host` replace the base origin.
 */
function isNodePath(path: string): boolean {
  if (!path.startsWith("/")) {
    return false
  }
  try {
    return new URL(path, PATH_CHECK_ORIGIN).origin === PATH_CHECK_ORIGIN
  } catch {
    return false
  }
}

/** Build a full URL from a base URL, path, and optional query params. */
function buildUrl(baseUrl: string, path: string, params?: Record<string, string>): string {
  const url = new URL(path, baseUrl)
  if (params) {
    for (const [key, value] of Object.entries(params)) {
      url.searchParams.set(key, value)
    }
  }
  return url.toString()
}

/**
 * Normalise an `api_addr` value to a base URL using the given scheme.
 *
 * rqlite's `/nodes` response returns `api_addr` values that may or may not
 * include a scheme (e.g. `"http://localhost:4001"` or `"localhost:4001"`).
 * This ensures the result is always a valid base URL.
 */
function normaliseBaseUrl(apiAddr: string, scheme: string): string {
  if (apiAddr.startsWith("http://") || apiAddr.startsWith("https://")) {
    // Strip any trailing path so we get a clean base URL.
    const parsed = new URL(apiAddr)
    return `${parsed.protocol}//${parsed.host}`
  }
  return `${scheme}://${apiAddr}`
}

/** A host and its port, as `host:port`, `[v6]:port` or a name. */
const HOST_PORT = /^(?:\[[0-9a-fA-F:.]+\]|[^\s:/?#[\]@]+):(\d{1,5})$/

/**
 * Strip an `http://` or `https://` scheme from a configured host and check what's left is
 * `host:port`.
 * @param value the configured host
 * @param field the config field, named in the error
 * @returns the host without its scheme
 * @throws {ConfigError} when the host isn't `host:port`
 */
function hostPortOf(value: unknown, field: string): string {
  if (typeof value !== "string") {
    throw new ConfigError(`${field} must be a string of the form host:port`)
  }
  const unschemed = value.replace(/^https?:\/\//, "")
  // A loop, not /\/+$/: that regex backtracks on a long run of slashes not at the end.
  let end = unschemed.length
  while (end > 0 && unschemed[end - 1] === "/") {
    end--
  }
  const bare = unschemed.slice(0, end)
  const match = HOST_PORT.exec(bare)
  const port = match === null ? 0 : Number(match[1])
  if (port < 1 || port > 65535) {
    throw new ConfigError(
      `${field} ${JSON.stringify(value)} must be host:port, such as localhost:4001`
    )
  }
  return bare
}

/**
 * The primary host without a scheme. A scheme is accepted only when it matches `tls`.
 * @param host the configured `host`
 * @param scheme the client's scheme, from `tls`
 * @returns the host as `host:port`
 * @throws {ConfigError} when the host's scheme disagrees with `tls`
 */
function primaryHost(host: string, scheme: string): string {
  const given = /^(https?):\/\//.exec(host)?.[1]
  if (given !== undefined && given !== scheme) {
    throw new ConfigError(
      `host ${JSON.stringify(host)} says ${given} but tls is ${String(scheme === "https")}`
    )
  }
  return hostPortOf(host, "host")
}

/**
 * Check a config before the client uses it, so a mistake fails at construction, not on every
 * request.
 * @param config the client config
 * @throws {ConfigError} naming the first field that is out of range
 */
function validateConfig(config: RqliteConfig): void {
  hostPortOf(config.host, "host")
  for (const [i, seed] of (config.hosts ?? []).entries()) {
    hostPortOf(seed, `hosts[${String(i)}]`)
  }
  validateHostList(config.redirectHosts, "redirectHosts")
  validateHostList(config.peerHosts, "peerHosts")
  const positive = {
    timeoutMs: config.timeoutMs,
    maxResponseBytes: config.maxResponseBytes,
    discoveryRefreshMs: config.discoveryRefreshMs
  }
  for (const [field, value] of Object.entries(positive)) {
    if (value !== undefined && !(Number.isFinite(value) && value > 0)) {
      throw new ConfigError(`${field} must be a positive finite number, got ${String(value)}`)
    }
  }
  const counts = {
    maxRetries: config.maxRetries,
    maxRedirects: config.maxRedirects,
    retryBaseDelayMs: config.retryBaseDelayMs,
    retryBudgetMs: config.retryBudgetMs
  }
  for (const [field, value] of Object.entries(counts)) {
    if (value !== undefined && !(Number.isInteger(value) && value >= 0)) {
      throw new ConfigError(`${field} must be a whole number of 0 or more, got ${String(value)}`)
    }
  }
}

/**
 * The base URL (`scheme://host:port`) of an absolute http or https URL, or undefined when it isn't
 * one.
 * @param value the candidate
 * @returns the normalised base URL
 */
function parseBaseUrl(value: string): string | undefined {
  try {
    const url = new URL(value)
    if ((url.protocol !== "http:" && url.protocol !== "https:") || url.host === "") {
      return undefined
    }
    return `${url.protocol}//${url.host}`
  } catch {
    return undefined
  }
}

/** Whether a base URL's scheme is one the client may send requests over. */
function hasAllowedScheme(baseUrl: string, allowedSchemes: Set<string>): boolean {
  return allowedSchemes.has(new URL(baseUrl).protocol)
}

/**
 * The origin of a URL with its port always written out, so `http://node:80` and
 * `https://node:443` stay distinct.
 * @param href the URL
 * @returns `scheme://hostname:port`
 */
function originOf(href: string): string {
  const url = new URL(href)
  const port = url.port === "" ? (url.protocol === "https:" ? "443" : "80") : url.port
  return `${url.protocol}//${url.hostname}:${port}`
}

/** Whether a URL hostname is an IPv4 or IPv6 literal, which a `.domain` entry never matches. */
function isIpLiteral(hostname: string): boolean {
  return hostname.startsWith("[") || /^\d+\.\d+\.\d+\.\d+$/.test(hostname)
}

/**
 * Whether a URL's host matches a `redirectHosts` or `peerHosts` entry: `.domain` matches any host
 * under the domain, `host:port` that host and port, and a bare host that host on any port.
 * @param url the URL to check
 * @param entries the allowlist
 * @returns true when an entry matches
 */
function matchesHost(url: URL, entries: readonly string[]): boolean {
  const { hostname } = url
  const port = Number(originOf(url.href).split(":").at(-1))
  return entries.some((entry) => {
    if (entry.startsWith(".")) {
      return !isIpLiteral(hostname) && hostname.endsWith(entry.toLowerCase())
    }
    const match = HOST_PORT.exec(entry)
    const name = match === null ? entry : entry.slice(0, entry.length - match[1].length - 1)
    return (
      new URL(`http://${name}`).hostname === hostname &&
      (match === null || Number(match[1]) === port)
    )
  })
}

/**
 * Check a `redirectHosts` or `peerHosts` list: each entry a `host`, `host:port` or `.domain`.
 * @param entries the configured list
 * @param field the config field, named in the error
 * @throws {ConfigError} naming the first entry that isn't one
 */
function validateHostList(entries: unknown, field: string): void {
  if (entries === undefined) {
    return
  }
  if (!Array.isArray(entries)) {
    throw new ConfigError(`${field} must be an array of hosts`)
  }
  for (const [i, entry] of (entries as unknown[]).entries()) {
    const bare = typeof entry === "string" && entry.startsWith(".") ? entry.slice(1) : entry
    if (typeof bare !== "string" || bare === "" || /[\s/?#@\\]/.test(bare) || !parsesAsHost(bare)) {
      throw new ConfigError(
        `${field}[${String(i)}] ${JSON.stringify(entry)} must be host, host:port or .domain`
      )
    }
  }
}

/** Whether `value` parses as the host part of an http URL. */
function parsesAsHost(value: string): boolean {
  try {
    return new URL(`http://${value}`).host !== ""
  } catch {
    return false
  }
}

/**
 * Build the initial ordered peer list from the primary host and optional seed hosts.
 * The primary host is always first.
 *
 * @throws {ConfigError} When a seed's scheme is not allowed, such as an `http://` seed
 *   on a `tls: true` client, which would send credentials and SQL in plaintext.
 */
function buildPeerList(
  scheme: string,
  host: string,
  extraHosts: string[] | undefined,
  allowedSchemes: Set<string>
): string[] {
  const primary = `${scheme}://${primaryHost(host, scheme)}`
  if (extraHosts === undefined || extraHosts.length === 0) {
    return [primary]
  }
  const extras = extraHosts.map((h) => {
    const url = normaliseBaseUrl(h, scheme)
    if (!hasAllowedScheme(url, allowedSchemes)) {
      throw new ConfigError(`seed host ${h} is not https; a tls client refuses plaintext peers`)
    }
    return url
  })
  return [primary, ...extras.filter((u) => u !== primary)]
}

/** Encode basic auth credentials as a header value (UTF-8 safe). */
function encodeBasicAuth(auth: RqliteAuth): string {
  const credentials = `${auth.username}:${auth.password}`
  const encoded = new TextEncoder().encode(credentials)
  let binary = ""
  for (const byte of encoded) {
    binary += String.fromCharCode(byte)
  }
  return `Basic ${btoa(binary)}`
}

/**
 * Validate a redirect Location URL against allowed schemes.
 * Returns the URL string if valid, or `undefined` if disallowed.
 */
function validateRedirectUrl(location: string, allowedSchemes: Set<string>): string | undefined {
  try {
    const parsed = new URL(location)
    if (!allowedSchemes.has(parsed.protocol)) {
      return undefined
    }
    return parsed.toString()
  } catch {
    return undefined
  }
}

/**
 * Link external abort signals to a per-request controller.
 * Returns a cleanup function that removes all listeners.
 */
function linkSignals(target: AbortController, ...signals: (AbortSignal | undefined)[]): () => void {
  const handlers: [AbortSignal, () => void][] = []
  for (const signal of signals) {
    if (signal === undefined) {
      continue
    }
    const handler = (): void => {
      target.abort()
    }
    signal.addEventListener("abort", handler)
    handlers.push([signal, handler])
    if (signal.aborted) {
      target.abort()
    }
  }
  return () => {
    for (const [signal, handler] of handlers) {
      signal.removeEventListener("abort", handler)
    }
  }
}

/**
 * Sleep for the given number of milliseconds, ending early when any signal aborts.
 * @param ms the delay
 * @param signals signals that cut the sleep short
 * @returns true when the full delay passed, false when a signal aborted
 */
async function sleep(ms: number, ...signals: (AbortSignal | undefined)[]): Promise<boolean> {
  const live = signals.filter((signal): signal is AbortSignal => signal !== undefined)
  if (live.some((signal) => signal.aborted)) {
    return false
  }
  if (ms <= 0) {
    return true
  }
  return new Promise((resolve) => {
    const finish = (completed: boolean): void => {
      clearTimeout(timer)
      for (const signal of live) {
        signal.removeEventListener("abort", onAbort)
      }
      resolve(completed)
    }
    const onAbort = (): void => {
      finish(false)
    }
    const timer = setTimeout(() => {
      finish(true)
    }, ms)
    for (const signal of live) {
      signal.addEventListener("abort", onAbort)
    }
  })
}

/** Decides whether and when one call retries, within a retry count and a time budget. */
class RetryPlan {
  private readonly maxRetries: number
  private readonly baseDelayMs: number
  private readonly timeoutMs: number
  private readonly budgetMs: number
  private failures = 0
  private retries = 0
  /** When the budget runs out, in epoch milliseconds; the first failure starts it. */
  private endsAt = Number.POSITIVE_INFINITY

  constructor(
    maxRetries: number,
    baseDelayMs: number,
    timeoutMs: number,
    budgetMs = Math.max(DEFAULT_RETRY_BUDGET_MS, timeoutMs)
  ) {
    this.maxRetries = maxRetries
    this.baseDelayMs = baseDelayMs
    this.timeoutMs = timeoutMs
    this.budgetMs = budgetMs
  }

  /**
   * Count a failed attempt.
   * @param retry whether it may be sent again
   * @returns how long to wait before the next attempt, or undefined to give up
   */
  next(retry: Retry): number | undefined {
    // An election outlasts a few quick retries, so only the budget bounds waiting for a leader.
    if (retry === "transient") {
      this.retries++
    }
    if (retry === "never" || this.maxRetries === 0 || this.retries > this.maxRetries) {
      return undefined
    }
    if (this.failures === 0) {
      this.endsAt = Date.now() + this.budgetMs
    }
    const delay = jitteredDelay(this.baseDelayMs, this.failures)
    this.failures++
    return Date.now() + delay < this.endsAt ? delay : undefined
  }

  /**
   * The next attempt's timeout: the call's, cut to what is left of the budget.
   * @returns the timeout: at least 1 ms, since a redirect can land on the budget's edge
   */
  attemptTimeoutMs(): number {
    return Math.max(1, Math.min(this.timeoutMs, this.endsAt - Date.now()))
  }
}

/** Calculate a jittered delay for capped exponential backoff. */
function jitteredDelay(baseDelay: number, attempt: number): number {
  const delay = Math.min(baseDelay * 2 ** attempt, Math.max(baseDelay, MAX_RETRY_DELAY_MS))
  return Math.round(delay * (0.5 + Math.random() * 0.5))
}

/**
 * The error for a response whose status isn't the one the call wanted. Reads the start of the body
 * for `ConnectionError.body`, except on an auth failure.
 * @param response the response
 * @param url the URL that answered
 * @param writes whether the request may carry writes
 * @returns the error
 */
async function statusError(response: Response, url: string, writes: boolean): Promise<ClientError> {
  if (response.status === 401 || response.status === 403) {
    await discard(response)
    return new AuthenticationError(response.status === 401 ? "unauthorized" : "forbidden")
  }
  const read = await readText(response, ERROR_BODY_BYTES, true).catch((error: unknown) => {
    // An abort mid-body is the request's timeout, cancel or destroy; anything else just loses
    // the body.
    if (error instanceof DOMException && error.name === "AbortError") {
      throw error
    }
    return undefined
  })
  const body = read?.ok === true && read.text !== "" ? read.text : undefined
  return new ConnectionError(`rqlite returned HTTP ${String(response.status)}`, {
    url,
    body,
    status: response.status,
    outcomeUnknown: writes && !refused(response.status, body)
  })
}

/**
 * Whether an HTTP error proves rqlite applied nothing: it had no leader, or refused the request
 * itself. A 408 is a queued write still waiting for its flush.
 * @param status the response's status
 * @param body the start of its body
 * @returns true when nothing was applied
 */
function refused(status: number, body: string | undefined): boolean {
  return isNoLeader(status, body) || (status < 500 && status !== 408)
}

/**
 * Decode a response's JSON body, or map its failure status to an error. Rejects when the body can't
 * be read, so the caller treats it as a transport failure.
 */
async function handleResponse<T>(
  response: Response,
  url: string,
  writes: boolean,
  maxBytes: number,
  parse: JsonParser | undefined
): Promise<Result<T, ClientError>> {
  if (!response.ok) {
    return err(await statusError(response, url, writes))
  }

  const read = await readJson(response, maxBytes, parse)
  if (read.ok) {
    return ok(read.value as T)
  }
  return err(
    read.cause === undefined
      ? new ConnectionError("response too large", { url, outcomeUnknown: writes })
      : new ConnectionError("failed to parse response as JSON", {
          url,
          cause: read.cause,
          outcomeUnknown: writes
        })
  )
}

type BodyRead = { ok: true; text: string } | { ok: false }

/**
 * Read a response body as text, never buffering more than `maxBytes`.
 * @param response the response to read
 * @param maxBytes the most bytes read
 * @param truncate keep the first `maxBytes` of a longer body instead of refusing it
 * @returns the text, or `ok: false` when the body is longer than `maxBytes` and not truncated
 */
async function readText(
  response: Response,
  maxBytes: number,
  truncate: boolean
): Promise<BodyRead> {
  const declared = Number(response.headers.get("content-length"))
  // Typed as possibly missing: a custom fetch may return a response object with no body field.
  const stream = response.body as ReadableStream<Uint8Array> | null | undefined
  if (!truncate && declared > maxBytes) {
    await stream?.cancel().catch(() => undefined)
    return { ok: false }
  }
  // A custom fetch may hand back a response with no body stream.
  if (stream === null || stream === undefined) {
    const text = await response.text()
    if (text.length <= maxBytes) {
      return { ok: true, text }
    }
    return truncate ? { ok: true, text: text.slice(0, maxBytes) } : { ok: false }
  }
  const reader = stream.getReader()
  const chunks: Uint8Array[] = []
  let total = 0
  try {
    for (;;) {
      const { done, value } = await reader.read()
      if (done) {
        break
      }
      const room = maxBytes - total
      if (value.byteLength > room) {
        if (!truncate) {
          return { ok: false }
        }
        chunks.push(value.subarray(0, room))
        total += room
        break
      }
      chunks.push(value)
      total += value.byteLength
    }
  } finally {
    void reader.cancel().catch(() => undefined)
  }
  const bytes = new Uint8Array(total)
  let offset = 0
  for (const chunk of chunks) {
    bytes.set(chunk, offset)
    offset += chunk.byteLength
  }
  return { ok: true, text: new TextDecoder().decode(bytes) }
}

/**
 * Encode a request body as JSON, before anything is sent.
 * @param body the statements, or undefined for a request with no body
 * @returns the JSON text, or a QueryError when the body can't be encoded
 */
function encodeBody(body: unknown): Result<string | undefined, QueryError> {
  if (body === undefined) {
    return ok(undefined)
  }
  try {
    return ok(stringifyJson(body))
  } catch (error) {
    if (error instanceof IllFormedStringError) {
      return err(
        new QueryError("statement has a string that is not well-formed utf-16", { cause: error })
      )
    }
    return err(new QueryError("statements cannot be encoded as json", { cause: error }))
  }
}

/**
 * Cancel a response body the client won't read, so the runtime can release its connection. Node's
 * fetch holds a pooled connection until the body is consumed or collected.
 * @param response the response being dropped
 */
async function discard(response: Response): Promise<void> {
  // A custom fetch may hand back a response with no body stream.
  const stream = response.body as ReadableStream<Uint8Array> | null | undefined
  if (stream !== null && stream !== undefined && !response.bodyUsed) {
    await stream.cancel().catch(() => undefined)
  }
}

/** Decodes a JSON response body. */
type JsonParser = (text: string) => unknown

/**
 * Read a response body as JSON, never buffering more than `maxBytes`.
 * @param response the response to read
 * @param maxBytes the most bytes read
 * @param parse decodes the body text; `undefined` for the native `JSON.parse`
 * @returns the parsed value, or `ok: false` with the parse error as `cause` for a complete body that
 *   isn't JSON, and with no `cause` for one longer than `maxBytes`
 * @throws the transport's error when the body can't be read to its end
 */
async function readJson(
  response: Response,
  maxBytes: number,
  parse: JsonParser | undefined
): Promise<{ ok: true; value: unknown } | { ok: false; cause?: SyntaxError }> {
  try {
    // A custom fetch may hand back a response with no body stream, and only text() and json().
    const stream = response.body as ReadableStream<Uint8Array> | null | undefined
    if ((stream === null || stream === undefined) && parse === undefined) {
      return { ok: true, value: await response.json() }
    }
    const read = await readText(response, maxBytes, false)
    return read.ok ? { ok: true, value: (parse ?? JSON.parse)(read.text) } : read
  } catch (error) {
    if (error instanceof SyntaxError) {
      return { ok: false, cause: error }
    }
    throw error
  }
}

/** Error codes that prove a request never reached a server (Bun and Node spellings). */
const NEVER_SENT_CODES = new Set([
  "ConnectionRefused",
  "ECONNREFUSED",
  "FailedToOpenSocket",
  "ENOTFOUND",
  "EAI_AGAIN"
])

/**
 * Deno's fetch sets no error code. Its cause's message names the failed phase, and a `Connect`
 * failure (refused, unresolvable, unreachable) means no byte of the request left.
 */
const DENO_CONNECT_FAILURE = "client error (Connect)"

/** Whether a fetch error proves the request was never sent, so even a write may be retried. */
function neverSent(error: unknown): boolean {
  for (let e: unknown = error, depth = 0; e instanceof Error && depth < 4; depth++) {
    const { code } = e as Error & { code?: unknown }
    if (typeof code === "string" && NEVER_SENT_CODES.has(code)) {
      return true
    }
    if (e.message.includes(DENO_CONNECT_FAILURE)) {
      return true
    }
    e = e.cause
  }
  return false
}

/** Whether a call may be sent again after it may have reached a server: any call but a write. */
function isIdempotent(call: HttpCall): boolean {
  return call.idempotent !== false
}

/** The statuses a node or a proxy before it answers while it is briefly unavailable. */
const UNAVAILABLE_STATUSES = new Set([502, 503, 504])

/** rqlite's whole 503 body while the cluster has no leader: it applied nothing. */
const NO_LEADER = /^leader not found\s*$/

/** Whether an HTTP error says the cluster has no leader. */
function isNoLeader(status: number, body: string | undefined): boolean {
  return status === 503 && NO_LEADER.test(body ?? "")
}

/**
 * Whether an HTTP error may be retried: no leader always, since nothing was applied, and any other
 * unavailable status only on a read.
 * @param call the call
 * @param error the error its response mapped to
 * @returns the kind of retry
 */
function retryAfterStatus(call: HttpCall, error: ClientError): Retry {
  if (!ConnectionError.isError(error) || error.status === undefined) {
    return "never"
  }
  if (isNoLeader(error.status, error.body)) {
    return "leader"
  }
  return UNAVAILABLE_STATUSES.has(error.status) && isIdempotent(call) ? "transient" : "never"
}

/**
 * Map a failed fetch or body read to a ConnectionError.
 * @param error what the runtime threw
 * @param url the URL of the attempt
 * @param timedOut whether the attempt's timer had fired
 * @param outcomeUnknown whether it was a write that may have been applied
 * @returns the error, with the runtime's as its `cause`
 */
function mapFetchError(
  error: unknown,
  url: string,
  timedOut: boolean,
  outcomeUnknown: boolean
): ConnectionError {
  if (timedOut || (error instanceof DOMException && error.name === "AbortError")) {
    return new ConnectionError("request timed out", {
      url,
      cause: error,
      reason: "timeout",
      outcomeUnknown
    })
  }

  if (error instanceof TypeError) {
    return new ConnectionError("network error", {
      url,
      cause: error,
      outcomeUnknown
    })
  }

  return new ConnectionError("unexpected fetch error", {
    url,
    cause: error instanceof Error ? error : undefined,
    outcomeUnknown
  })
}

// =============================================================================
// Execute Response Parsing
// =============================================================================

/** Raw rqlite execute endpoint response. */
type RqliteExecuteResponse = {
  results?: RqliteExecuteResultItem[]
  error?: string
}

/** rqlite's structured per-statement error, sent instead of or beside `error`. */
type RqliteErrorV2 = {
  message?: string
  sqlite?: { code?: number; extended_code?: number }
}

/** The error fields every per-statement result item may carry. */
type RqliteItemError = {
  error?: string
  error_v2?: RqliteErrorV2
}

/**
 * The error a per-statement result reports, from `error_v2` first, then `error`.
 * @param item the result item
 * @param statementIndex its index in the batch
 * @returns the error, or undefined when the statement succeeded
 */
function itemError(item: RqliteItemError, statementIndex: number): QueryError | undefined {
  const raw: unknown = item.error_v2
  const hasV2 = raw !== undefined && raw !== null
  if (!hasV2 && item.error === undefined) {
    return undefined
  }
  const v2 = isRecord(raw) ? (raw as RqliteErrorV2) : undefined
  const message =
    typeof v2?.message === "string" && v2.message !== ""
      ? v2.message
      : typeof raw === "string" && raw !== ""
        ? raw
        : (item.error ?? "statement failed")
  const sqlite = isRecord(v2?.sqlite) ? v2.sqlite : undefined
  return new QueryError(message, {
    statementIndex,
    code: typeof sqlite?.code === "number" ? sqlite.code : undefined,
    extendedCode: typeof sqlite?.extended_code === "number" ? sqlite.extended_code : undefined
  })
}

/** A single result item from rqlite's execute response. */
type RqliteExecuteResultItem = RqliteItemError & {
  last_insert_id?: number | bigint
  rows_affected?: number
  time?: number
  // A statement with RETURNING runs through rqlite's query path and comes back with rows instead.
  columns?: string[]
  types?: string[]
  values?: SqlValue[][]
}

/**
 * Map an execute result item, reading the rows a `RETURNING` clause produced when it has columns.
 * @param item the result item
 * @returns the result, whose count falls back to the number of returned rows
 */
function executeResult(item: RqliteExecuteResultItem): ExecuteResult {
  if (!Array.isArray(item.columns)) {
    return {
      lastInsertId: item.last_insert_id ?? 0,
      rowsAffected: item.rows_affected ?? 0,
      time: item.time
    }
  }
  const values = decodeRows(item.values)
  return {
    lastInsertId: item.last_insert_id ?? 0,
    rowsAffected: item.rows_affected ?? values.length,
    time: item.time,
    rows: { columns: item.columns, types: item.types ?? [], values }
  }
}

/**
 * Add the parameters that shape every data response: BLOBs as byte arrays, which tells them from
 * text, and timings when the client asks for them.
 */
function withFormat(
  params: Record<string, string> | undefined,
  defaults: CallDefaults
): Record<string, string> {
  return { ...params, blob_array: "", ...(defaults.timings === true && { timings: "" }) }
}

/**
 * Turn each BLOB in a result's rows, sent as an array of bytes, into a `Uint8Array`, in place.
 * @param rows the rows as parsed
 * @returns the same rows
 */
function decodeRows(rows: unknown[][] | undefined): SqlValue[][] {
  for (const row of rows ?? []) {
    for (const [i, cell] of row.entries()) {
      if (Array.isArray(cell)) {
        row[i] = Uint8Array.from(cell as number[])
      }
    }
  }
  return (rows ?? []) as SqlValue[][]
}

/** Build query parameters for execute requests. */
function buildExecuteParams(
  options: ExecuteOptions | undefined,
  requestTimeoutMs: number
): Record<string, string> | undefined {
  if (options === undefined) {
    return undefined
  }

  const params: Record<string, string> = {}
  if (options.transaction === true) {
    params.transaction = ""
  }
  if (options.queue === true) {
    params.queue = ""
  }
  if (options.wait === true) {
    params.wait = ""
    // The server answers 408 before the client gives up, so a slow flush reads as one.
    params.timeout = `${String(serverTimeoutMs(requestTimeoutMs))}ms`
  }
  return Object.keys(params).length > 0 ? params : undefined
}

/**
 * How long the server may take over a request (a queue flush, probing the cluster's nodes): four
 * fifths of the request timeout, so its answer arrives before the client aborts.
 * @param requestTimeoutMs the request timeout
 * @returns the server's limit, in whole milliseconds, at least 1
 */
function serverTimeoutMs(requestTimeoutMs: number): number {
  return Math.max(1, Math.floor((requestTimeoutMs * 4) / 5))
}

/**
 * Parse the raw rqlite execute response into typed results.
 * @param raw the parsed JSON body
 * @param expected the number of statements sent
 * @param transaction whether they ran in a transaction
 * @returns the results, or the error rqlite or the response shape reported
 */
function parseExecuteResponse(
  raw: unknown,
  expected: number,
  transaction: boolean
): Result<ExecuteResult[], ClientError> {
  const items = resultItems<RqliteExecuteResultItem>(raw, "execute", expected, true, transaction)
  if (!items.ok) {
    return items
  }

  return settleBatch(
    items.value.map((item, statementIndex) => {
      const failure = itemError(item, statementIndex)
      return failure === undefined ? ok(executeResult(item)) : err(failure)
    }),
    transaction,
    expected
  )
}

/**
 * Parse rqlite's reply to a queued write.
 * @param raw the body, parsed with 64-bit integers kept exact
 * @returns the sequence number, or the error rqlite or the response shape reported
 */
function parseQueuedResponse(raw: unknown): Result<QueuedResult, ClientError> {
  const body = isRecord(raw) ? raw : {}
  if (typeof body.error === "string") {
    return err(new QueryError(body.error, { outcomeUnknown: true }))
  }
  const sequenceNumber = body.sequence_number
  return typeof sequenceNumber === "bigint" || typeof sequenceNumber === "number"
    ? ok({ queued: true, sequenceNumber: String(sequenceNumber) })
    : err(
        new ConnectionError("missing sequence number in queued response", { outcomeUnknown: true })
      )
}

/**
 * Return a batch's results when every statement succeeded, or a {@link BatchError} carrying each
 * statement's outcome when any failed.
 * @param outcomes one outcome per statement, in order
 * @param transaction whether the batch ran in a transaction
 * @returns the results, or the batch error
 */
function settleBatch<T>(
  outcomes: Result<T, QueryError>[],
  transaction: boolean,
  expected = outcomes.length
): Result<T[], ClientError> {
  const failedIndex = outcomes.findIndex((outcome) => !outcome.ok)
  if (failedIndex === -1) {
    return ok(outcomes.map((outcome) => (outcome as { ok: true; value: T }).value))
  }
  const failure = (outcomes[failedIndex] as { ok: false; error: QueryError }).error
  if (!transaction) {
    return err(new BatchError(failure, failedIndex, outcomes, false))
  }
  // rqlite rolled the transaction back: nothing before the failure stuck, and nothing after ran.
  const settled: Result<unknown, QueryError>[] = []
  for (let i = 0; i < expected; i++) {
    if (i === failedIndex) {
      settled.push(err(failure))
    } else if (i < failedIndex) {
      settled.push(
        err(new QueryError("rolled back with the failed transaction", { statementIndex: i }))
      )
    } else {
      settled.push(
        err(new QueryError("not run: the transaction failed earlier", { statementIndex: i }))
      )
    }
  }
  return err(new BatchError(failure, failedIndex, settled, true))
}

// =============================================================================
// Query Response Parsing
// =============================================================================

/** Raw rqlite query endpoint response. */
type RqliteQueryResponse = {
  results?: RqliteQueryResultItem[]
  error?: string
}

/** A single result item from rqlite's query response. */
type RqliteQueryResultItem = RqliteItemError & {
  columns?: string[]
  types?: string[]
  values?: SqlValue[][]
  time?: number
}

/**
 * The read parameters every reading call sends: the consistency level and freshness, each from the
 * call or else the client's default.
 * @param options the call's read options
 * @param defaults the client-wide defaults
 * @returns the query parameters
 */
function readParams(
  options: ReadOptions | undefined,
  defaults: CallDefaults
): Record<string, string> {
  const level = options?.level ?? defaults.consistencyLevel
  const freshness = options?.freshness === undefined ? defaults.freshness : options.freshness
  const params: Record<string, string> = {}
  if (level !== undefined) {
    params.level = level
  }
  // rqlite checks freshness only on reads it serves at `none`, which `auto` may resolve to.
  const mayBeStale = level === "none" || level === "auto"
  if (mayBeStale && freshness !== undefined && freshness !== null) {
    params.freshness = freshness.freshness
    if (freshness.freshnessStrict === true) {
      params.freshness_strict = ""
    }
  }
  return params
}

/**
 * Parse the raw rqlite query response into typed results.
 * @param raw the parsed JSON body
 * @param expected the number of statements sent
 * @returns the results, or the error rqlite or the response shape reported
 */
function parseQueryResponse(
  raw: unknown,
  expected: number,
  transaction: boolean
): Result<QueryResult[], ClientError> {
  const items = resultItems<RqliteQueryResultItem>(raw, "query", expected, false)
  if (!items.ok) {
    return items
  }

  return settleBatch(
    items.value.map((item, statementIndex): Result<QueryResult, QueryError> => {
      const failure = itemError(item, statementIndex)
      if (failure !== undefined) {
        return err(failure)
      }
      return ok({
        columns: item.columns ?? [],
        types: item.types ?? [],
        values: decodeRows(item.values),
        time: item.time
      })
    }),
    transaction
  )
}

// =============================================================================
// Request Response Parsing
// =============================================================================

/** Raw rqlite request endpoint response (mixed execute/query). */
type RqliteRequestResponse = {
  results?: RqliteRequestResultItem[]
  error?: string
}

/** A single result item from rqlite's request response — may be execute or query shaped. */
type RqliteRequestResultItem = RqliteItemError & {
  last_insert_id?: number | bigint
  rows_affected?: number
  columns?: string[]
  types?: string[]
  values?: SqlValue[][]
  time?: number
}

/** Build query parameters for unified request operations. */
function buildRequestParams(
  options: RequestBatchOptions | undefined,
  defaults: CallDefaults
): Record<string, string> | undefined {
  const params: Record<string, string> = options?.transaction === true ? { transaction: "" } : {}
  Object.assign(params, readParams(options, defaults))
  return Object.keys(params).length > 0 ? params : undefined
}

/**
 * Parse the raw rqlite request response into typed results. The reply says which kind each is: only
 * one with rows has `columns` or `types`.
 * @param raw the parsed JSON body
 * @param expected the number of statements sent
 * @param transaction whether they ran in a transaction
 * @returns the results, or the error rqlite or the response shape reported
 */
function parseRequestResponse(
  raw: unknown,
  expected: number,
  transaction: boolean
): Result<RequestResult[], ClientError> {
  const items = resultItems<RqliteRequestResultItem>(raw, "request", expected, true, transaction)
  if (!items.ok) {
    return items
  }

  return settleBatch(
    items.value.map((item, i): Result<RequestResult, QueryError> => {
      const failure = itemError(item, i)
      if (failure !== undefined) {
        return err(failure)
      }
      if (item.columns !== undefined || item.types !== undefined) {
        return ok({
          type: "query",
          columns: item.columns ?? [],
          types: item.types ?? [],
          values: decodeRows(item.values),
          time: item.time
        })
      }
      return ok({ type: "execute", ...executeResult(item) })
    }),
    transaction,
    expected
  )
}

// =============================================================================
// Response Shape Checks
// =============================================================================

/** Whether a parsed JSON value is a non-null object. */
function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null
}

/** Whether a result item's optional field is absent or an array. */
const arrayOrAbsent = (value: unknown): boolean => value === undefined || Array.isArray(value)

/**
 * Check a response body before the parsers read its `results`. rqlite reports most failures of a
 * whole request as HTTP 200 with a top-level `error`, which becomes a QueryError. Otherwise
 * `results` must be an array of non-null objects, one per statement sent, whose `columns`, `types`
 * and `values` are arrays when present, and each `values` row an array.
 * @param raw the parsed JSON body
 * @param kind the endpoint, named in the error
 * @param expected the number of statements sent
 * @param writes whether the request may carry writes, so a failure leaves its outcome unknown
 * @returns the result items, or an error naming what was wrong
 */
function resultItems<Item>(
  raw: unknown,
  kind: string,
  expected: number,
  writes: boolean,
  transaction = false
): Result<Item[], ClientError> {
  const unknown = { outcomeUnknown: writes }
  if (isRecord(raw) && typeof raw.error === "string") {
    return err(new QueryError(raw.error, unknown))
  }
  if (isRecord(raw) && raw.results === undefined) {
    return err(new ConnectionError(`missing results in ${kind} response`, unknown))
  }
  const items = isRecord(raw) ? raw.results : undefined
  const wellFormed =
    Array.isArray(items) &&
    items.every(
      (item) =>
        isRecord(item) &&
        arrayOrAbsent(item.columns) &&
        arrayOrAbsent(item.types) &&
        arrayOrAbsent(item.values) &&
        (item.values === undefined || (item.values as unknown[]).every(Array.isArray))
    )
  if (!wellFormed) {
    return err(new ConnectionError(`malformed ${kind} response`, unknown))
  }
  // A failed transaction stops at the failing statement, so its results end with that error.
  const last: unknown = items.at(-1)
  const stoppedTransaction =
    transaction &&
    items.length > 0 &&
    items.length < expected &&
    isRecord(last) &&
    (last.error !== undefined || (last.error_v2 !== undefined && last.error_v2 !== null))
  if (items.length !== expected && !stoppedTransaction) {
    return err(
      new ConnectionError(
        `${kind} response has ${String(items.length)} results for ${String(expected)} statements`,
        unknown
      )
    )
  }
  return ok(items as Item[])
}

// =============================================================================
// Nodes Response Parsing
// =============================================================================

/**
 * The query parameters of a `/nodes` call. Without `timeout`, rqlite waits 30 seconds for a node
 * that hangs.
 * @param probeTimeoutMs how long the server waits for each node
 * @returns the parameters
 */
function nodesParams(probeTimeoutMs: number): Record<string, string> {
  return { timeout: `${String(probeTimeoutMs)}ms`, retries: "0" }
}

/** Raw node object from rqlite's `/nodes` endpoint. */
type RqliteNodeItem = {
  id?: string
  api_addr?: string
  addr: string
  voter?: boolean
  leader: boolean
  reachable: boolean
  version?: string
  error?: string
  time?: number
  time_s?: string
}

/** Raw response from rqlite's `/nodes` endpoint. */
type RqliteNodesResponse = Record<string, RqliteNodeItem>

/**
 * Map a raw `/nodes` response to typed nodes.
 * @param raw the parsed JSON body
 * @returns the nodes, or undefined when the body is not an object of node objects, each with a
 *   boolean `reachable` and, if present, a string `api_addr`
 */
function parseNodesResponse(raw: unknown): ClusterNode[] | undefined {
  if (!isRecord(raw) || Array.isArray(raw)) {
    return undefined
  }
  const values = Object.values(raw)
  const wellFormed = values.every(
    (node) =>
      isRecord(node) &&
      (node.api_addr === undefined || typeof node.api_addr === "string") &&
      typeof node.reachable === "boolean"
  )
  if (!wellFormed) {
    return undefined
  }
  return (values as RqliteNodeItem[]).map((node) => ({
    id: node.id,
    apiAddr: node.api_addr,
    addr: node.addr,
    voter: node.voter !== false,
    leader: node.leader,
    reachable: node.reachable,
    version: node.version,
    error: node.error,
    time: node.time,
    timeS: node.time_s
  }))
}
