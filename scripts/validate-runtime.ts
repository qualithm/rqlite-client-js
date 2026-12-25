#!/usr/bin/env bun
/**
 * Cross-runtime validation script.
 *
 * Tests that the built library can be imported and used correctly across
 * different JavaScript runtimes (Bun, Node.js, Deno), and that its requests
 * behave the same over each one's own fetch.
 *
 * Run with: bun run scripts/validate-runtime.ts
 */

import { spawn } from "node:child_process"
import { mkdtemp, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"

// ── Test Code ─────────────────────────────────────────────────────────

function getTestCode(importPath: string): string {
  return `
import { createServer } from "node:http";

import {
  RqliteClient,
  createRqliteClient,
  RqliteError,
  ConnectionError,
  QueryError,
  AuthenticationError,
  ConfigError,
} from "${importPath}";

let passed = 0;
let failed = 0;

function assert(condition, label) {
  if (condition) {
    passed++;
  } else {
    failed++;
    console.error("FAIL:", label);
  }
}

// Check exports exist
assert(typeof RqliteClient === "function", "RqliteClient is a function");
assert(typeof createRqliteClient === "function", "createRqliteClient is a function");
assert(typeof RqliteError === "function", "RqliteError is a function");
assert(typeof ConnectionError === "function", "ConnectionError is a function");
assert(typeof QueryError === "function", "QueryError is a function");
assert(typeof AuthenticationError === "function", "AuthenticationError is a function");
assert(typeof ConfigError === "function", "ConfigError is a function");

// Test client construction
try {
  const client = new RqliteClient({ host: "localhost:4001" });
  assert(client instanceof RqliteClient, "RqliteClient constructor works");
} catch (error) {
  failed++;
  console.error("FAIL: RqliteClient constructor threw:", error);
}

// Test that a failed call throws a typed error
try {
  const client = new RqliteClient({ host: "localhost:4001" });
  client.destroy();
  await client.query("SELECT 1");
  assert(false, "a call on a destroyed client throws");
} catch (error) {
  assert(ConnectionError.isError(error), "a failed call throws a ConnectionError");
}

// Test factory function
try {
  const client = createRqliteClient({ host: "localhost:4001" });
  assert(client instanceof RqliteClient, "createRqliteClient works");
} catch (error) {
  failed++;
  console.error("FAIL: createRqliteClient threw:", error);
}

// Test error hierarchy
try {
  const connErr = new ConnectionError("test connection error");
  assert(ConnectionError.isError(connErr), "ConnectionError.isError works");
  assert(RqliteError.isError(connErr), "ConnectionError is RqliteError");

  const queryErr = new QueryError("test query error");
  assert(QueryError.isError(queryErr), "QueryError.isError works");

  const authErr = new AuthenticationError("test auth error");
  assert(AuthenticationError.isError(authErr), "AuthenticationError.isError works");

  const configErr = new ConfigError("test config error");
  assert(ConfigError.isError(configErr), "ConfigError.isError works");
} catch (error) {
  failed++;
  console.error("FAIL: error hierarchy threw:", error);
}

// Test TLS configuration
try {
  const client = new RqliteClient({ host: "localhost:4001", tls: true });
  assert(client instanceof RqliteClient, "TLS client construction works");
} catch (error) {
  failed++;
  console.error("FAIL: TLS client construction threw:", error);
}

// ── Real requests to local servers, with the runtime's own fetch ──

const seen = [];
let mode = "answer";

/** A node that records each request, then does what \`mode\` says. */
function node(request, response) {
  let body = "";
  request.on("data", (chunk) => { body += chunk; });
  request.on("end", () => {
    seen.push({
      method: request.method,
      path: new URL(request.url, "http://node").pathname,
      auth: request.headers.authorization,
      body,
    });
    if (mode === "hang") {
      return;
    }
    if (mode === "drop") {
      request.socket.destroy();
      return;
    }
    if (mode === "cut") {
      response.writeHead(200, { "Content-Type": "application/json", "Content-Length": "1000" });
      response.write('{"results":[');
      setTimeout(() => request.socket.destroy(), 20);
      return;
    }
    response.writeHead(200, { "Content-Type": "application/json" });
    response.end(
      request.url.startsWith("/db/execute")
        ? '{"results":[{"last_insert_id":1,"rows_affected":1}]}'
        : '{"results":[{"columns":["n"],"types":["integer"],"values":[[1]]}]}'
    );
  });
}

const leader = createServer(node);

let redirectStatus = 301;
let leaderHost = "";

/** A node that sends every request to the leader. */
const follower = createServer((request, response) => {
  request.resume();
  request.on("end", () => {
    response.writeHead(redirectStatus, { Location: "http://" + leaderHost + request.url });
    response.end();
  });
});

async function listen(server) {
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  return "127.0.0.1:" + server.address().port;
}

function connect(host, options) {
  return new RqliteClient({
    host,
    hosts: [leaderHost],
    clusterDiscovery: false,
    retryBaseDelayMs: 1,
    timeoutMs: 5000,
    auth: { username: "u", password: "p" },
    ...options,
  });
}

/** Run one check from a clean slate; anything it throws fails it. */
async function check(label, run) {
  seen.length = 0;
  mode = "answer";
  try {
    await run((condition, detail) => assert(condition, label + ": " + detail));
  } catch (error) {
    assert(false, label + " threw " + error);
  }
}

async function failure(call) {
  try {
    await call;
    return undefined;
  } catch (error) {
    return error;
  }
}

leaderHost = await listen(leader);
const followerHost = await listen(follower);
const closed = createServer();
const refusedHost = await listen(closed);
await new Promise((resolve) => closed.close(resolve));

const INSERT = "INSERT INTO t VALUES(1)";

for (const status of [301, 307]) {
  redirectStatus = status;
  await check("a " + status + " redirect of a GET", async (expect) => {
    await connect(followerHost).get("/db/query", { q: "SELECT 1" });
    expect(seen.length === 1 && seen[0].method === "GET", "the leader gets one GET");
    expect(seen[0]?.auth?.startsWith("Basic "), "the leader gets the credentials");
  });
  await check("a " + status + " redirect of a POST", async (expect) => {
    const result = await connect(followerHost).execute(INSERT);
    expect(result.rowsAffected === 1, "the write succeeds");
    expect(seen.length === 1 && seen[0].method === "POST", "the leader gets one POST");
    expect(seen[0]?.body.includes(INSERT), "the leader gets the statement");
    expect(seen[0]?.auth?.startsWith("Basic "), "the leader gets the credentials");
  });
}

await check("a timeout", async (expect) => {
  mode = "hang";
  const error = await failure(connect(leaderHost, { timeoutMs: 200, hosts: [] }).execute(INSERT));
  expect(ConnectionError.isError(error) && error.reason === "timeout", "is reported as one");
  expect(error?.outcomeUnknown === true, "leaves the write's outcome unknown");
});

for (const [name, host] of [["refused", refusedHost], ["unresolvable", "no-such-host.invalid:4001"]]) {
  await check("a write to a " + name + " host", async (expect) => {
    const result = await connect(host).execute(INSERT);
    expect(result.rowsAffected === 1 && seen.length === 1, "fails over, once");
  });
}

for (const [name, broken] of [["before the response", "drop"], ["in the response body", "cut"]]) {
  await check("a connection lost " + name, async (expect) => {
    mode = broken;
    const host = await listen(createServer(node));
    const error = await failure(connect(host).execute(INSERT));
    expect(ConnectionError.isError(error) && error.reason === undefined, "is a ConnectionError");
    expect(error?.outcomeUnknown === true, "leaves the write's outcome unknown");
    expect(seen.length === 1, "never sends the write again");
  });
}

// Deno's fetch resends any request whose pooled connection closes before an answer (qualithm/pm#7623).
for (const [name, first] of [
  ["a read", (client) => client.query("SELECT 1")],
  ["a write", (client) => client.execute(INSERT)],
]) {
  await check("a write whose connection, left open by " + name + ", is lost", async (expect) => {
    const client = connect(await listen(createServer(node)), { hosts: [] });
    await first(client);
    seen.length = 0;
    mode = "drop";
    const error = await failure(client.execute(INSERT));
    expect(error?.outcomeUnknown === true, "leaves the write's outcome unknown");
    expect(seen.length === 1, "reaches the server once, not " + seen.length + " times");
    client.destroy();
  });
}

console.log(\`Passed: \${passed}, Failed: \${failed}\`);
process.exit(failed > 0 ? 1 : 0);
`.trim()
}

// ── Runtime Detection ─────────────────────────────────────────────────

type RuntimeInfo = {
  name: string
  command: string
  args: string[]
  available: boolean
  version?: string
}

async function checkRuntime(
  name: string,
  command: string,
  versionArg: string
): Promise<RuntimeInfo> {
  return new Promise((resolve) => {
    const proc = spawn(command, [versionArg], { stdio: ["ignore", "pipe", "ignore"] })
    let version = ""

    proc.stdout.on("data", (data: Buffer) => {
      version += data.toString()
    })

    proc.on("error", () => {
      resolve({ name, command, args: [], available: false })
    })

    proc.on("close", (code) => {
      resolve({
        name,
        command,
        args: [],
        available: code === 0,
        version: version.trim().split("\n")[0]
      })
    })
  })
}

// ── Test Runner ───────────────────────────────────────────────────────

async function runTest(
  runtime: RuntimeInfo,
  testFile: string,
  testDir: string,
  importMapPath: string
): Promise<{ success: boolean; output: string }> {
  return new Promise((resolve) => {
    let args = [...runtime.args]
    // Add import map for Deno
    if (runtime.name === "Deno") {
      args = ["run", "--allow-read", "--allow-env", "--allow-net", `--import-map=${importMapPath}`]
    }
    args.push(testFile)

    const proc = spawn(runtime.command, args, { cwd: testDir, stdio: ["ignore", "pipe", "pipe"] })
    let output = ""

    proc.stdout.on("data", (data: Buffer) => {
      output += data.toString()
    })
    proc.stderr.on("data", (data: Buffer) => {
      output += data.toString()
    })

    proc.on("error", (error) => {
      resolve({ success: false, output: error.message })
    })

    proc.on("close", (code) => {
      resolve({ success: code === 0, output: output.trim() })
    })
  })
}

// ── Main ──────────────────────────────────────────────────────────────

async function main(): Promise<void> {
  console.log("Cross-Runtime Validation")
  console.log("========================\n")

  // Check available runtimes
  const runtimes: RuntimeInfo[] = await Promise.all([
    checkRuntime("Bun", "bun", "--version").then((r) => ({ ...r, args: ["run"] })),
    checkRuntime("Node.js", "node", "--version").then((r) => ({
      ...r,
      args: ["--experimental-vm-modules"]
    })),
    checkRuntime("Deno", "deno", "--version").then((r) => ({
      ...r,
      args: ["run", "--allow-read", "--allow-env", "--allow-net", "--node-modules-dir=auto"]
    }))
  ])

  console.log("Available runtimes:")
  for (const runtime of runtimes) {
    const status = runtime.available ? `✓ ${runtime.version ?? "unknown"}` : "✗ not found"
    console.log(`  ${runtime.name}: ${status}`)
  }
  console.log()

  const available = runtimes.filter((r) => r.available)
  if (available.length === 0) {
    console.error("No runtimes available for testing")
    process.exit(1)
  }

  // Create temporary test directory
  const tmpDir = await mkdtemp(join(tmpdir(), "rqlite-client-test-"))
  const distPath = join(process.cwd(), "dist", "index.js")

  try {
    // Write test file that imports directly from dist using absolute path
    const testFile = join(tmpDir, "test.mjs")
    await writeFile(testFile, getTestCode(distPath))

    // Create import map for Deno (no external dependencies needed)
    const importMapPath = join(tmpDir, "import_map.json")
    await writeFile(
      importMapPath,
      JSON.stringify({
        imports: {}
      })
    )

    // Run tests
    console.log("Running validation tests:")
    console.log("-".repeat(40))

    let passed = 0
    let failed = 0

    for (const runtime of available) {
      process.stdout.write(`${runtime.name}: `)
      const result = await runTest(runtime, testFile, tmpDir, importMapPath)

      if (result.success) {
        console.log("✓ PASS")
        passed++
      } else {
        console.log("✗ FAIL")
        console.log(`  Output: ${result.output}`)
        failed++
      }
    }

    console.log("-".repeat(40))
    console.log()
    console.log(`Results: ${String(passed)} passed, ${String(failed)} failed`)
    console.log()

    if (failed > 0) {
      process.exit(1)
    }
  } finally {
    // Cleanup
    await rm(tmpDir, { recursive: true, force: true })
  }
}

main().catch((error: unknown) => {
  console.error("Validation failed:", error)
  process.exit(1)
})
