/**
 * Authentication example.
 *
 * Demonstrates connecting to a rqlite node that requires basic authentication.
 *
 * Requires a running rqlite node (see examples/README.md).
 *
 * @example
 * ```bash
 * bun run examples/authentication.ts
 * ```
 */

/* eslint-disable no-console */

import { AuthenticationError, createRqliteClient } from "@qualithm/rqlite-client"

async function main(): Promise<void> {
  console.log("=== Authentication ===\n")

  // Connect with basic auth credentials
  console.log("--- Authenticated client ---")
  const client = createRqliteClient({
    host: "localhost:4001",
    auth: {
      username: "admin",
      password: "secret"
    }
  })

  const result = await client.query("SELECT 1 AS value")
  console.log("  Authenticated successfully")
  console.log("  Result:", result.values)

  // Handle authentication errors
  console.log("\n--- Wrong credentials ---")
  const bad = createRqliteClient({
    host: "localhost:4001",
    auth: {
      username: "wrong",
      password: "credentials"
    }
  })

  try {
    await bad.query("SELECT 1")
  } catch (error) {
    if (!AuthenticationError.isError(error)) {
      throw error
    }
    console.log(`  Expected auth failure: ${error.message}`)
  }

  // TLS connection
  console.log("\n--- TLS connection ---")
  const tlsClient = createRqliteClient({
    host: "rqlite.example.com:4001",
    tls: true,
    auth: {
      username: "admin",
      password: "secret"
    }
  })

  const { ready } = await tlsClient.ready()
  console.log(`  Node ready: ${String(ready)}`)

  console.log("\nDone.")
}

main().catch(console.error)
