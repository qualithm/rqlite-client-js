/**
 * Integration tests for rqlite client against a real rqlite instance.
 *
 * These tests require Docker. Run with:
 *   bun run test:integration
 *
 * The harness starts an rqlite container before tests and stops it after.
 */

import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest"

import { RqliteClient } from "../../client"
import { AuthenticationError, QueryError } from "../../errors"
import { real } from "../../real"
import type { Statement } from "../../types"
import { isErr, isOk, settle } from "../settle"
import {
  AUTH_USER,
  getRqliteAuthHost,
  getRqliteHost,
  startRqlite,
  stopRqlite,
  waitForReady
} from "./harness"

let client: RqliteClient
let tableCount = 0
/** This test's own table, created empty in `beforeEach`, so no test sees another's rows. */
let users = ""

beforeAll(async () => {
  startRqlite()
  await waitForReady()
  client = new RqliteClient({ host: getRqliteHost(), timings: true })
}, 60_000)

afterAll(() => {
  stopRqlite()
})

beforeEach(async () => {
  tableCount++
  users = `test_users_${String(tableCount)}`
  const created = await settle(
    client.execute(`CREATE TABLE ${users} (id INTEGER PRIMARY KEY, name TEXT, email TEXT)`)
  )
  expect(isOk(created)).toBe(true)
})

async function insertUser(name: string): Promise<void> {
  const result = await settle(
    client.execute(`INSERT INTO ${users}(name, email) VALUES(?, ?)`, [
      name,
      `${name.toLowerCase()}@example.com`
    ])
  )
  expect(isOk(result)).toBe(true)
}

describe("rqlite integration", () => {
  describe("cluster status", () => {
    it("returns node status", async () => {
      const result = await settle(client.status())

      expect(isOk(result)).toBe(true)
      if (result.ok) {
        expect(result.value).toHaveProperty("build")
        expect(result.value).toHaveProperty("store")
      }
    })

    it("reports node as ready", async () => {
      const result = await settle(client.ready())

      expect(isOk(result)).toBe(true)
      if (result.ok) {
        expect(result.value.ready).toBe(true)
      }
    })

    it("reports a single node as leader", async () => {
      expect(await settle(client.isLeader())).toEqual({ ok: true, value: true })
    })

    it("lists cluster nodes", async () => {
      const result = await settle(client.nodes())

      expect(isOk(result)).toBe(true)
      if (result.ok) {
        expect(result.value.length).toBeGreaterThanOrEqual(1)
        const node = result.value[0]
        expect(node.id).toBeDefined()
        expect(node.apiAddr).toBeDefined()
        expect(node.reachable).toBe(true)
      }
    })
  })

  describe("execute and query", () => {
    it("creates a table", async () => {
      const result = await settle(
        client.execute(
          `CREATE TABLE ${users}_extra (id INTEGER PRIMARY KEY, name TEXT, email TEXT)`
        )
      )

      expect(isOk(result)).toBe(true)
      if (result.ok) {
        expect(result.value.time).toBeGreaterThanOrEqual(0)
      }
    })

    it("inserts a row", async () => {
      const result = await settle(
        client.execute(`INSERT INTO ${users}(name, email) VALUES(?, ?)`, [
          "Alice",
          "alice@example.com"
        ])
      )

      expect(isOk(result)).toBe(true)
      if (result.ok) {
        expect(result.value.rowsAffected).toBe(1)
        expect(result.value.lastInsertId).toBeGreaterThan(0)
      }
    })

    it("queries rows", async () => {
      await insertUser("Alice")
      const result = await settle(client.query(`SELECT * FROM ${users} WHERE name = ?`, ["Alice"]))

      expect(isOk(result)).toBe(true)
      if (result.ok) {
        expect(result.value.columns).toContain("name")
        expect(result.value.columns).toContain("email")
        expect(result.value.values).toHaveLength(1)
        expect(result.value.values[0]).toContain("Alice")
      }
    })

    it("rejects with QueryError for invalid SQL", async () => {
      const result = await settle(client.execute("INVALID SQL STATEMENT"))

      expect(isErr(result)).toBe(true)
      if (!result.ok) {
        expect(QueryError.isError(result.error)).toBe(true)
      }
    })
  })

  describe("values on the wire", () => {
    it("binds a whole-number real as REAL", async () => {
      const result = await settle(client.query("SELECT ? / 2", [real(3)]))

      expect(isOk(result)).toBe(true)
      if (result.ok) {
        expect(result.value.values[0][0]).toBe(1.5)
      }
    })

    it("round-trips bytes through a BLOB column", async () => {
      const bytes = new Uint8Array([0, 1, 2, 255])
      const empty = new Uint8Array()
      const created = await settle(
        client.execute(`CREATE TABLE ${users}_blobs (data BLOB, named BLOB)`)
      )
      expect(isOk(created)).toBe(true)

      const inserted = await settle(
        client.execute(`INSERT INTO ${users}_blobs VALUES(?, ?) RETURNING data`, [bytes, empty])
      )
      expect(inserted).toMatchObject({ ok: true, value: { rows: { values: [[bytes]] } } })

      const result = await settle(
        client.queryBatch([
          [
            `SELECT data, named, typeof(data) FROM ${users}_blobs WHERE data = :data`,
            { data: bytes }
          ]
        ])
      )
      expect(result).toMatchObject({ ok: true, value: [{ values: [[bytes, empty, "blob"]] }] })
    })

    it("refuses a string rqlite would store as bytes, and writes nothing", async () => {
      const result = await settle(
        client.execute(`INSERT INTO ${users}(name) VALUES(?)`, ["x'6869'"])
      )

      expect(isErr(result)).toBe(true)
      expect(await settle(client.query(`SELECT COUNT(*) FROM ${users}`))).toMatchObject({
        ok: true,
        value: { values: [[0]] }
      })
    })

    it("stores a hex string as the bytes it spells with allowHexBlobStrings", async () => {
      const permissive = new RqliteClient({ host: getRqliteHost(), allowHexBlobStrings: true })
      const inserted = await settle(
        permissive.execute(`INSERT INTO ${users}(name) VALUES(?)`, ["x'6869'"])
      )
      expect(isOk(inserted)).toBe(true)

      const result = await settle(permissive.query(`SELECT name, typeof(name) FROM ${users}`))
      expect(result).toMatchObject({ ok: true, value: { values: [["hi", "blob"]] } })
    })

    it("round-trips an astral string unchanged", async () => {
      const name = "rocket 🚀 𝄞"
      await insertUser(name)
      const result = await settle(client.query(`SELECT name FROM ${users}`))

      expect(isOk(result)).toBe(true)
      if (result.ok) {
        expect(result.value.values[0][0]).toBe(name)
      }
    })

    it("reports a UNIQUE violation with its extended code", async () => {
      const created = await settle(
        client.execute(`CREATE UNIQUE INDEX ${users}_email ON ${users}(email)`)
      )
      expect(isOk(created)).toBe(true)
      await insertUser("Uma")

      const result = await settle(
        client.execute(`INSERT INTO ${users}(name, email) VALUES(?, ?)`, ["Uma", "uma@example.com"])
      )

      expect(isErr(result)).toBe(true)
      if (!result.ok) {
        expect(QueryError.isError(result.error)).toBe(true)
        const error = result.error as QueryError
        expect(error.isConstraintViolation()).toBe(true)
        expect(error.extendedCode).toBe(2067)
      }
    })
  })

  describe("batch operations", () => {
    it("executes a batch of statements", async () => {
      const result = await settle(
        client.executeBatch([
          [`INSERT INTO ${users}(name, email) VALUES(?, ?)`, "Bob", "bob@example.com"],
          [`INSERT INTO ${users}(name, email) VALUES(?, ?)`, "Charlie", "charlie@example.com"]
        ])
      )

      expect(isOk(result)).toBe(true)
      if (result.ok) {
        expect(result.value).toHaveLength(2)
        expect(result.value[0].rowsAffected).toBe(1)
        expect(result.value[1].rowsAffected).toBe(1)
      }
    })

    it("queries a batch of statements", async () => {
      await insertUser("Bob")
      await insertUser("Charlie")
      await insertUser("Dana")
      const result = await settle(
        client.queryBatch([
          [`SELECT * FROM ${users} WHERE name = ?`, "Bob"],
          [`SELECT COUNT(*) FROM ${users}`]
        ])
      )

      expect(isOk(result)).toBe(true)
      if (result.ok) {
        expect(result.value).toHaveLength(2)
        expect(result.value[0].values).toHaveLength(1)
        expect(result.value[1].values[0][0]).toBe(3)
      }
    })
  })

  describe("queued writes", () => {
    it("accepts a queued execute", async () => {
      const result = await settle(
        client.execute(
          `INSERT INTO ${users}(name, email) VALUES(?, ?)`,
          ["Queued", "queued@example.com"],
          { queue: true }
        )
      )

      expect(isOk(result) && result.value.sequenceNumber).toMatch(/^\d+$/)
    })

    it("accepts a queued execute that waits for the flush", async () => {
      const result = await settle(
        client.execute(
          `INSERT INTO ${users}(name, email) VALUES(?, ?)`,
          ["Waited", "waited@example.com"],
          { queue: true, wait: true }
        )
      )

      expect(isOk(result) && result.value.sequenceNumber).toMatch(/^\d+$/)
    })

    it("applies a queued batch once the flush it waited for is done", async () => {
      const result = await settle(
        client.executeBatch(
          [[`INSERT INTO ${users}(name, email) VALUES(?, ?)`, "Waited", "waited@example.com"]],
          { queue: true, wait: true }
        )
      )
      expect(isOk(result)).toBe(true)

      const query = await settle(
        client.query(`SELECT COUNT(*) FROM ${users} WHERE name = 'Waited'`)
      )
      expect(isOk(query)).toBe(true)
      if (query.ok) {
        expect(query.value.values[0][0]).toBe(1)
      }
    })
  })

  describe("transactions", () => {
    it("executes statements in a transaction", async () => {
      const result = await settle(
        client.executeBatch(
          [
            [`INSERT INTO ${users}(name, email) VALUES(?, ?)`, "TxnUser1", "txn1@example.com"],
            [`INSERT INTO ${users}(name, email) VALUES(?, ?)`, "TxnUser2", "txn2@example.com"]
          ],
          { transaction: true }
        )
      )

      expect(isOk(result)).toBe(true)
      if (result.ok) {
        expect(result.value).toHaveLength(2)
      }

      // Verify both rows exist
      const query = await settle(
        client.query(`SELECT COUNT(*) FROM ${users} WHERE name LIKE 'TxnUser%'`)
      )
      expect(isOk(query)).toBe(true)
      if (query.ok) {
        expect(query.value.values[0][0]).toBe(2)
      }
    })
  })

  describe("unified request", () => {
    it("handles mixed read/write operations", async () => {
      const result = await settle(
        client.requestBatch([
          [`INSERT INTO ${users}(name, email) VALUES(?, ?)`, "ReqUser", "req@example.com"],
          [`SELECT * FROM ${users} WHERE name = ?`, "ReqUser"]
        ])
      )

      expect(isOk(result)).toBe(true)
      if (result.ok) {
        expect(result.value).toHaveLength(2)
        expect(result.value[0].type).toBe("execute")
        expect(result.value[1].type).toBe("query")
        if (result.value[1].type === "query") {
          expect(result.value[1].values).toHaveLength(1)
        }
      }
    })
  })

  describe("unified request rows", () => {
    it("returns the rows of a WITH statement", async () => {
      await insertUser("Wendy")
      const result = await settle(
        client.requestBatch([[`WITH named AS (SELECT name FROM ${users}) SELECT name FROM named`]])
      )

      expect(isOk(result)).toBe(true)
      if (result.ok) {
        expect(result.value[0].type).toBe("query")
        if (result.value[0].type === "query") {
          expect(result.value[0].values).toEqual([["Wendy"]])
        }
      }
    })

    it("returns the rows of an INSERT ... RETURNING", async () => {
      const result = await settle(
        client.requestBatch([
          [
            `INSERT INTO ${users}(name, email) VALUES(?, ?) RETURNING name`,
            "Ret",
            "ret@example.com"
          ]
        ])
      )

      expect(isOk(result)).toBe(true)
      if (result.ok) {
        expect(result.value[0].type).toBe("query")
        if (result.value[0].type === "query") {
          expect(result.value[0].values).toEqual([["Ret"]])
        }
      }
    })
  })

  describe("authentication", () => {
    it("rejects with AuthenticationError without credentials", async () => {
      const anonymous = new RqliteClient({ host: getRqliteAuthHost() })

      const result = await settle(anonymous.query("SELECT 1"))

      expect(isErr(result)).toBe(true)
      if (!result.ok) {
        expect(AuthenticationError.isError(result.error)).toBe(true)
      }
    })

    it("rejects with AuthenticationError for a wrong password", async () => {
      const wrong = new RqliteClient({
        host: getRqliteAuthHost(),
        auth: { username: AUTH_USER.username, password: "wrong" }
      })

      const result = await settle(wrong.query("SELECT 1"))

      expect(isErr(result)).toBe(true)
      if (!result.ok) {
        expect(AuthenticationError.isError(result.error)).toBe(true)
      }
    })

    it("queries with valid credentials", async () => {
      const authed = new RqliteClient({ host: getRqliteAuthHost(), auth: AUTH_USER })

      const result = await settle(authed.query("SELECT 1"))

      expect(isOk(result)).toBe(true)
      if (result.ok) {
        expect(result.value.values).toEqual([[1]])
      }
    })
  })

  describe("consistency levels", () => {
    it.each(["weak", "linearizable", "strong", "auto"] as const)("queries at %s", async (level) => {
      await insertUser("Erin")
      const result = await settle(
        client.query(`SELECT COUNT(*) FROM ${users}`, undefined, { level })
      )

      expect(isOk(result)).toBe(true)
      if (result.ok) {
        expect(result.value.values[0][0]).toBe(1)
      }
    })

    it("queries with none consistency", async () => {
      const result = await settle(
        client.query(`SELECT COUNT(*) FROM ${users}`, undefined, {
          level: "none"
        })
      )

      expect(isOk(result)).toBe(true)
    })
  })

  describe("keyset pages", () => {
    async function walk(key: string | string[]): Promise<unknown[]> {
      const rows: unknown[] = []
      for await (const page of client.queryPaginated(`SELECT id, name FROM ${users};`, [], {
        mode: "keyset",
        key,
        pageSize: 4
      })) {
        expect(page.offset).toBe(rows.length)
        rows.push(...page.rows.values)
      }
      return rows
    }

    it("return every row exactly once, in key order", async () => {
      const ids = [9, 3, 12, 1, 7, 10, 2, 8, 5, 11, 4, 6]
      const inserts = ids.map(
        (id): Statement => [
          `INSERT INTO ${users}(id, name) VALUES(?, ?)`,
          id,
          `group-${String(id % 2)}`
        ]
      )
      expect(isOk(await settle(client.executeBatch(inserts)))).toBe(true)
      const sorted = [...ids].sort((a, b) => a - b)

      expect(await walk("id")).toEqual(sorted.map((id) => [id, `group-${String(id % 2)}`]))
      expect(await walk(["name", "id"])).toEqual([
        ...sorted.filter((id) => id % 2 === 0).map((id) => [id, "group-0"]),
        ...sorted.filter((id) => id % 2 === 1).map((id) => [id, "group-1"])
      ])
    })

    it("fail on a key column the result doesn't have", async () => {
      await insertUser("Alice")

      await expect(walk("missing")).rejects.toBeInstanceOf(QueryError)
    })
  })

  describe("paginated queries", () => {
    it("pages through SQL that ends in a semicolon or holds its own LIMIT, in order", async () => {
      const rows = [3, 1, 5, 2, 4].map(
        (id): Statement => [`INSERT INTO ${users}(id) VALUES(?)`, id]
      )
      expect(isOk(await settle(client.executeBatch(rows)))).toBe(true)
      const idsOf = async (sql: string): Promise<unknown[]> => {
        const ids: unknown[] = []
        for await (const page of client.queryPaginated(sql, [], { pageSize: 2 })) {
          ids.push(...page.rows.values.map(([id]) => id))
        }
        return ids
      }

      expect(await idsOf(`SELECT id FROM ${users} ORDER BY id DESC;`)).toEqual([5, 4, 3, 2, 1])
      expect(await idsOf(`SELECT id FROM ${users} ORDER BY id LIMIT 3`)).toEqual([1, 2, 3])
    })

    it("paginates over a multi-page result set", async () => {
      const statements: Statement[] = []
      for (let i = 1; i <= 10; i++) {
        statements.push([`INSERT INTO ${users}(id, name) VALUES(?, ?)`, i, `row-${String(i)}`])
      }
      const insertResult = await settle(client.executeBatch(statements))
      expect(isOk(insertResult)).toBe(true)

      // Paginate with pageSize=3 → expect 4 pages (3+3+3+1)
      const pages = []
      for await (const page of client.queryPaginated(
        `SELECT id, name FROM ${users} ORDER BY id`,
        [],
        { pageSize: 3 }
      )) {
        pages.push(page)
      }

      expect(pages).toHaveLength(4)

      // All values collected should cover ids 1–10
      const allIds = pages.flatMap((p) => p.rows.values.map((row) => row[0]))
      expect(allIds).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9, 10])

      // Last page should have hasMore=false
      expect(pages[pages.length - 1].hasMore).toBe(false)

      // All other pages should have hasMore=true
      for (let i = 0; i < pages.length - 1; i++) {
        expect(pages[i].hasMore).toBe(true)
        expect(pages[i].rows.values).toHaveLength(3)
      }
    })
  })
})
