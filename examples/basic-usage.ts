/**
 * Basic usage example.
 *
 * Demonstrates creating a client, inserting data, and reading it back.
 *
 * Requires a running rqlite node (see examples/README.md), at `RQLITE_HOST` (default
 * `localhost:4001`).
 *
 * @example
 * ```bash
 * bun run examples/basic-usage.ts
 * ```
 */

/* eslint-disable no-console */

import { createRqliteClient } from "@qualithm/rqlite-client"

async function main(): Promise<void> {
  console.log("=== Basic Usage ===\n")

  // Create a client connected to a local rqlite node
  const client = createRqliteClient({ host: process.env.RQLITE_HOST ?? "localhost:4001" })

  // Create a table
  console.log("--- Creating table ---")
  await client.execute(
    "CREATE TABLE IF NOT EXISTS users (id INTEGER PRIMARY KEY, name TEXT, email TEXT)"
  )
  console.log("  Table created")

  // Insert a row with parameterised values
  console.log("\n--- Inserting row ---")
  const insert = await client.execute("INSERT INTO users(name, email) VALUES(?, ?)", [
    "Alice",
    "alice@example.com"
  ])
  console.log(`  Inserted row (id: ${String(insert.lastInsertId)})`)

  // Query the data back
  console.log("\n--- Querying rows ---")
  const query = await client.query("SELECT * FROM users")

  console.log(`  Columns: ${query.columns.join(", ")}`)
  for (const row of query.values) {
    console.log(`  Row: ${row.join(", ")}`)
  }

  // Parameterised query
  console.log("\n--- Parameterised query ---")
  const find = await client.query("SELECT name, email FROM users WHERE name = ?", ["Alice"])
  console.log(`  Found ${String(find.values.length)} row(s)`)

  console.log("\nDone.")
}

main().catch((error: unknown) => {
  console.error(error)
  process.exitCode = 1
})
