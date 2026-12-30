#!/usr/bin/env bash
# Hold every `exports` target to the files `npm pack` would put in the package, as CI's Static
# Checks job does. Publishes nothing and writes nothing.
#
# Synced by `dx chat sync` from dx/chat-templates/checks/; change the template, not this file.

set -euo pipefail

node -e 'const p = require("./package.json"); const packed = new Set(JSON.parse(require("child_process").execSync("npm pack --dry-run --ignore-scripts --json", { encoding: "utf8" }))[0].files.map((f) => f.path)); const targets = []; const walk = (v) => { if (typeof v === "string") targets.push(v.replace(/^\.\//, "")); else if (v && typeof v === "object") Object.values(v).forEach(walk) }; walk(p.exports); const glob = (t) => new RegExp("^" + t.split("*").map((s) => s.replace(/[.+?^\x24{}()|[\]\\]/g, (c) => "\\" + c)).join(".+") + "\x24"); const missing = targets.filter((t) => (t.includes("*") ? ![...packed].some((f) => glob(t).test(f)) : !packed.has(t))); if (missing.length > 0) { console.error("exports targets missing from the packed files: " + missing.join(", ")); process.exit(1) } console.log("packed all " + targets.length + " exports targets")'
