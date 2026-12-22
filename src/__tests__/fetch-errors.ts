/**
 * What each runtime's fetch throws for a refused connection, captured from the real one. Bun puts
 * the code on the error itself, and Node.js on its cause. Deno's has none (`never-sent.test.ts`).
 */

/** Bun 1.5.0's error for a refused connection. */
export function bunRefused(): TypeError {
  return Object.assign(
    new TypeError("ECONNREFUSED: Unable to connect. Is the computer able to access the url?"),
    { code: "ECONNREFUSED" }
  )
}

/** Node.js 26's error for a refused connection. */
export function nodeRefused(): TypeError {
  return new TypeError("fetch failed", {
    cause: Object.assign(new Error("connect ECONNREFUSED 127.0.0.1:4001"), {
      code: "ECONNREFUSED"
    })
  })
}
