/**
 * Error handling example.
 *
 * Demonstrates the typed errors client methods throw, and how to narrow them.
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
  QueryError,
  type RqliteClientError,
  RqliteError
} from "@qualithm/rqlite-client"

// Name the kind of failure from the error's tag.
function describe(error: RqliteClientError): string {
  switch (error.tag) {
    case "ConnectionError":
      return "Network issue"
    case "QueryError":
      return "SQL issue"
    case "AuthenticationError":
      return "Auth issue"
    default: {
      // Fails to compile if the client adds an error class this switch doesn't handle.
      const unhandled: never = error
      throw new Error(`unhandled error: ${String(unhandled)}`)
    }
  }
}

async function main(): Promise<void> {
  console.log("=== Error Handling ===\n")

  // Every operation returns its value, or throws a typed RqliteClientError.
  const client = createRqliteClient({ host: "localhost:4001" })

  console.log("--- Success ---")
  const result = await client.query("SELECT 1")
  console.log("  Query succeeded:", result.values)

  // Narrow error types with static isError() methods.
  console.log("\n--- Error type narrowing ---")
  try {
    await client.execute("INVALID SQL STATEMENT")
  } catch (error) {
    if (ConnectionError.isError(error)) {
      console.log(`  Connection error: ${error.message}`)
      console.log(`  URL: ${error.url ?? "unknown"}`)
    } else if (QueryError.isError(error)) {
      console.log(`  SQL error in statement ${String(error.statementIndex)}: ${error.message}`)
    } else if (AuthenticationError.isError(error)) {
      console.log(`  Auth error: ${error.message}`)
    } else {
      throw error
    }
  }

  // A failed write says whether it may have been applied, and so whether it's safe to send again.
  console.log("\n--- Connection failure ---")
  const offline = createRqliteClient({ host: "localhost:9999", timeoutMs: 2000, maxRetries: 0 })
  try {
    await offline.execute("DELETE FROM sessions")
  } catch (error) {
    if (!ConnectionError.isError(error)) {
      throw error
    }
    console.log(`  Expected failure: ${error.message}`)
    console.log(`  May have been applied: ${String(error.outcomeUnknown)}`)
  }

  // Match errors using discriminant tags.
  console.log("\n--- Tag-based matching ---")
  try {
    await client.execute("DROP TABLE nonexistent_table")
  } catch (error) {
    if (!RqliteError.isError(error)) {
      throw error
    }
    console.log(`  ${describe(error as RqliteClientError)}`)
  }

  console.log("\nDone.")
}

main().catch(console.error)
