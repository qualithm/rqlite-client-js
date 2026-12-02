/**
 * Runs the documented examples against a real rqlite instance, as a reader would.
 *
 * Requires Docker and Bun. Run with:
 *   bun run test:integration
 */

import { execFileSync } from "node:child_process"
import { resolve } from "node:path"

import { afterAll, beforeAll, describe, expect, it } from "vitest"

import { getRqliteHost, startRqlite, stopRqlite, waitForReady } from "./harness"

const ROOT = resolve(import.meta.dirname, "../../..")

beforeAll(async () => {
  startRqlite()
  await waitForReady()
}, 60_000)

afterAll(() => {
  stopRqlite()
})

describe("examples", () => {
  it("runs basic-usage.ts to completion", () => {
    const output = execFileSync("bun", ["run", "examples/basic-usage.ts"], {
      cwd: ROOT,
      encoding: "utf8",
      env: { ...process.env, RQLITE_HOST: getRqliteHost() },
      timeout: 30_000
    })

    expect(output).toContain("Found 1 row(s)")
    expect(output).toContain("Done.")
  }, 60_000)
})
