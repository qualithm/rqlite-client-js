/**
 * Integration test harness for rqlite.
 *
 * Starts the rqlite containers in a compose project of their own, on host ports Docker picks, so a
 * run never collides with another rqlite on this machine or tears down a container started by hand:
 * `rqlite` with auth off, and `rqlite-auth` with the users in `auth.json`.
 *
 * Requires Docker to be running.
 */

import { execFileSync } from "node:child_process"
import { resolve } from "node:path"

const COMPOSE_FILE = resolve(import.meta.dirname, "../../../docker-compose.test.yaml")
const PROJECT = `rqlite-client-it-${String(process.pid)}-${String(Date.now())}`
const HEALTH_CHECK_INTERVAL = 500
const HEALTH_CHECK_TIMEOUT = 30_000

let host: string | undefined
let authHost: string | undefined

/** The user `auth.json` grants every permission on `rqlite-auth`. */
export const AUTH_USER = { username: "admin", password: "integration-test-only" }

function compose(...args: string[]): string {
  return execFileSync("docker", ["compose", "-p", PROJECT, "-f", COMPOSE_FILE, ...args], {
    encoding: "utf8",
    stdio: "pipe"
  })
}

function publishedPort(service: string): string {
  return compose("port", service, "4001").trim().split("\n")[0]
}

/**
 * Starts this run's rqlite containers and finds the host ports Docker published them on.
 *
 * @throws {Error} when a container doesn't start or its port can't be read
 */
export function startRqlite(): void {
  try {
    compose("up", "-d", "--wait")
    host = publishedPort("rqlite")
    authHost = publishedPort("rqlite-auth")
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    throw new Error(`failed to start rqlite container: ${message}`, {
      cause: error
    })
  }
}

/** Stops and removes this run's rqlite containers and their volumes, and nothing else. */
export function stopRqlite(): void {
  compose("down", "-v")
}

/**
 * Waits for rqlite to become ready by polling the /readyz endpoint.
 *
 * @throws {Error} when it isn't ready in time
 */
export async function waitForReady(): Promise<void> {
  const deadline = Date.now() + HEALTH_CHECK_TIMEOUT

  while (Date.now() < deadline) {
    try {
      const response = await fetch(`http://${getRqliteHost()}/readyz`)
      if (response.status === 200) {
        return
      }
    } catch {
      // Not ready yet
    }
    await new Promise((resolve) => setTimeout(resolve, HEALTH_CHECK_INTERVAL))
  }

  throw new Error(`rqlite did not become ready within ${String(HEALTH_CHECK_TIMEOUT)}ms`)
}

/**
 * The rqlite host address for test clients.
 *
 * @returns `host:port` of this run's container
 * @throws {Error} before `startRqlite` has run
 */
export function getRqliteHost(): string {
  if (host === undefined) {
    throw new Error("rqlite has not been started")
  }
  return host
}

/**
 * The auth-enabled rqlite host address for test clients.
 *
 * @returns `host:port` of this run's `rqlite-auth` container
 * @throws {Error} before `startRqlite` has run
 */
export function getRqliteAuthHost(): string {
  if (authHost === undefined) {
    throw new Error("rqlite has not been started")
  }
  return authHost
}
