/**
 * Error handling example.
 *
 * Demonstrates Result-based error handling and typed error narrowing.
 *
 * Requires a running rqlite node (see examples/README.md).
 *
 * @example
 * ```bash
 * bun run examples/error-handling.ts
 * ```
 */

/* eslint-disable no-console */

import {
  AuthenticationError,
  ConnectionError,
  createRqliteClient,
  QueryError
} from "@qualithm/rqlite-client"

async function main(): Promise<void> {
  console.log("=== Error Handling ===\n")

  // All operations return Result<T, RqliteClientError> — no exceptions thrown
  const client = createRqliteClient({ host: "localhost:4001" })

  // Basic Result checking
  console.log("--- Result checking ---")
  const result = await client.query("SELECT 1")
  if (result.ok) {
    console.log("  Query succeeded:", result.value.values)
  } else {
    console.log("  Query failed:", result.error.message)
  }

  // Narrow error types with static isError() methods.
  console.log("\n--- Error type narrowing ---")
  const bad = await client.execute("INVALID SQL STATEMENT")
  if (!bad.ok) {
    const { error } = bad

    if (ConnectionError.isError(error)) {
      console.log(`  Connection error: ${error.message}`)
      console.log(`  URL: ${error.url ?? "unknown"}`)
    } else if (QueryError.isError(error)) {
      console.log(`  SQL error in statement ${String(error.statementIndex)}: ${error.message}`)
    } else if (AuthenticationError.isError(error)) {
      console.log(`  Auth error: ${error.message}`)
    }
  }

  // Handle connection failures gracefully.
  console.log("\n--- Connection failure ---")
  const offline = createRqliteClient({ host: "localhost:9999", timeoutMs: 2000, maxRetries: 0 })
  const fail = await offline.query("SELECT 1")
  if (!fail.ok) {
    console.log(`  Expected failure: ${fail.error.message}`)
    console.log(`  Error class: ${fail.error.constructor.name}`)
  }

  // Match errors using discriminant tags.
  console.log("\n--- Tag-based matching ---")
  const tagResult = await client.execute("DROP TABLE nonexistent_table")
  if (!tagResult.ok) {
    switch (tagResult.error.tag) {
      case "ConnectionError":
        console.log("  Network issue")
        break
      case "QueryError":
        console.log("  SQL issue")
        break
      case "AuthenticationError":
        console.log("  Auth issue")
        break
      default: {
        // Fails to compile if the client adds an error class this switch doesn't handle.
        const unhandled: never = tagResult.error
        throw new Error(`unhandled error: ${String(unhandled)}`)
      }
    }
  }

  console.log("\nDone.")
}

main().catch(console.error)
