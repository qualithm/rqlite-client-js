/**
 * Records `src/__tests__/fixtures/rqlite-responses.json` from the rqlite image pinned in
 * `docker-compose.test.yaml`. Requires Docker.
 *
 *   bun run capture:fixtures
 *
 * Entries a single node can't produce are kept from the current file and listed in
 * `_source.handWritten`.
 */

import { readFileSync, writeFileSync } from "node:fs"
import { resolve } from "node:path"

import {
  AUTH_USER,
  getRqliteAuthHost,
  getRqliteHost,
  startRqlite,
  stopRqlite,
  waitForReady
} from "../src/__tests__/integration/harness"

type Entry = { status: number; body: unknown; headers?: Record<string, string> }
type Store = Record<string, Record<string, Entry>>

const ROOT = resolve(import.meta.dirname, "..")
const OUTPUT = resolve(ROOT, "src/__tests__/fixtures/rqlite-responses.json")
const HAND_WRITTEN = [
  "nodes.threeNodes",
  "errors.forbidden",
  "errors.serviceUnavailable",
  "errors.leaderRedirect"
]

function pinnedImage(): string {
  const compose = readFileSync(resolve(ROOT, "docker-compose.test.yaml"), "utf8")
  const match = /image:\s*(\S+?)(@sha256:\S+)?\s/.exec(compose)
  if (match === null) {
    throw new Error("no image in docker-compose.test.yaml")
  }
  return match[1]
}

async function call(
  host: string,
  path: string,
  statements?: unknown[],
  auth?: { username: string; password: string }
): Promise<Entry> {
  const headers: Record<string, string> = {}
  if (statements !== undefined) {
    headers["Content-Type"] = "application/json"
  }
  if (auth !== undefined) {
    headers.Authorization = `Basic ${btoa(`${auth.username}:${auth.password}`)}`
  }
  const response = await fetch(`http://${host}${path}`, {
    method: statements === undefined ? "GET" : "POST",
    headers,
    body: statements === undefined ? undefined : JSON.stringify(statements)
  })
  const text = await response.text()
  let body: unknown = text.trim()
  try {
    body = JSON.parse(text)
  } catch {
    // Plain-text body
  }
  return { status: response.status, body }
}

/** Keeps the status fields a reader checks the version against; the full body is several KB. */
function trimStatus(body: unknown): unknown {
  const status = body as {
    build: unknown
    http: { auth: unknown }
    store: { raft: { state: unknown; applied_index: unknown; commit_index: unknown } }
  }
  return {
    build: status.build,
    http: { auth: status.http.auth },
    store: {
      raft: {
        state: status.store.raft.state,
        applied_index: status.store.raft.applied_index,
        commit_index: status.store.raft.commit_index
      }
    }
  }
}

async function capture(previous: Store): Promise<Record<string, unknown>> {
  const host = getRqliteHost()
  const authHost = getRqliteAuthHost()
  const exec = async (statements: unknown[]): Promise<Entry> =>
    call(host, "/db/execute?timings", statements)
  const query = async (statements: unknown[]): Promise<Entry> =>
    call(host, "/db/query?timings", statements)

  const createTable = await exec([
    ["CREATE TABLE users (id INTEGER PRIMARY KEY, name TEXT, email TEXT)"]
  ])
  const insertRow = await exec([
    ["INSERT INTO users(name, email) VALUES(?, ?)", "Alice", "alice@example.com"]
  ])
  const insertBatch = await exec([
    ["INSERT INTO users(name, email) VALUES(?, ?)", "Bob", "bob@example.com"],
    ["INSERT INTO users(name, email) VALUES(?, ?)", "Charlie", "charlie@example.com"]
  ])
  const sqlError = await exec([["INVALID SQL"]])

  const selectRows = await query([["SELECT * FROM users WHERE id <= 2 ORDER BY id"]])
  const selectCount = await query([["SELECT COUNT(*) FROM users"]])
  const emptyResult = await query([["SELECT id, name FROM users WHERE id = -1"]])

  const status = await call(host, "/status")
  const singleNode = await call(host, "/nodes?timings")

  const unauthorized = await call(authHost, "/db/query", [["SELECT 1"]], {
    username: AUTH_USER.username,
    password: "wrong"
  })

  return {
    _source: {
      image: pinnedImage(),
      handWritten: HAND_WRITTEN
    },
    execute: { createTable, insertRow, insertBatch, sqlError },
    query: { selectRows, selectCount, emptyResult },
    status: { healthy: { status: status.status, body: trimStatus(status.body) } },
    nodes: { singleNode, threeNodes: previous.nodes.threeNodes },
    errors: {
      unauthorized,
      forbidden: previous.errors.forbidden,
      serviceUnavailable: previous.errors.serviceUnavailable,
      leaderRedirect: previous.errors.leaderRedirect
    }
  }
}

const previous = JSON.parse(readFileSync(OUTPUT, "utf8")) as Store
startRqlite()
try {
  await waitForReady()
  const store = await capture(previous)
  writeFileSync(OUTPUT, `${JSON.stringify(store, null, 2)}\n`)
} finally {
  stopRqlite()
}
