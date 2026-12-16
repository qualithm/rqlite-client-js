/**
 * Turns statements into the shape rqlite reads, refusing parameters it would silently change.
 */

import { QueryError } from "./errors.js"
import { err, ok, type Result } from "./result.js"
import type { SqlStatement, Statement } from "./types.js"

/**
 * Convert a call's statements to the shape rqlite reads, checking every parameter.
 * @param statements the statements, in order
 * @returns the statements as sent, or a `QueryError` naming the first parameter JSON would turn
 *   into NULL
 */
export function encodeStatements(statements: readonly Statement[]): Result<unknown[], QueryError> {
  const encoded: unknown[] = []
  for (const [statementIndex, statement] of statements.entries()) {
    const wire = toWire(statement)
    // Anything but an array goes as given; rqlite rejects what it can't read.
    if (!Array.isArray(wire)) {
      encoded.push(wire)
      continue
    }
    const [sql, ...params] = wire as unknown[]
    const problem = paramsProblem(params)
    if (problem !== undefined) {
      return err(
        new QueryError(`statement ${String(statementIndex)}: ${problem}`, { statementIndex })
      )
    }
    encoded.push([sql, ...params.map(encodeParam)])
  }
  return ok(encoded)
}

/** A {@link SqlStatement} object as `[sql, ...params]`, and anything else as it is. */
function toWire(statement: Statement): unknown {
  return isSqlStatement(statement) ? [statement.sql, ...(statement.params ?? [])] : statement
}

/** Whether a value is a {@link SqlStatement} object. */
export function isSqlStatement(value: unknown): value is SqlStatement {
  return (
    typeof value === "object" &&
    value !== null &&
    !Array.isArray(value) &&
    typeof (value as { sql?: unknown }).sql === "string"
  )
}

/**
 * The first problem among a statement's parameters.
 * @param params the positional parameters, or one map of named ones
 * @returns what is wrong and with which parameter, or undefined
 */
function paramsProblem(params: readonly unknown[]): string | undefined {
  for (const [i, param] of params.entries()) {
    const entries: [name: string, value: unknown][] = isNamedParams(param)
      ? Object.entries(param).map(([name, value]) => [`:${name}`, value])
      : [[String(i), param]]
    for (const [name, value] of entries) {
      const problem = valueProblem(value)
      if (problem !== undefined) {
        return `parameter ${name} ${problem}`
      }
    }
  }
  return undefined
}

/**
 * A parameter in the form rqlite binds: bytes as the array of numbers it reads as a BLOB, alone or
 * in a map of named parameters. `JSON.stringify` would send them as an object keyed by index.
 */
function encodeParam(param: unknown): unknown {
  if (param instanceof Uint8Array) {
    return Array.from(param)
  }
  return isNamedParams(param)
    ? Object.fromEntries(
        Object.entries(param).map(([name, value]) => [
          name,
          value instanceof Uint8Array ? Array.from(value) : value
        ])
      )
    : param
}

/** Why a value can't be bound, or undefined when it can: JSON would carry each of these as null. */
function valueProblem(value: unknown): string | undefined {
  if (typeof value === "number") {
    return Number.isFinite(value) ? undefined : "is not a finite number"
  }
  if (value === undefined) {
    return "is undefined; pass null to bind NULL"
  }
  return typeof value === "function" || typeof value === "symbol"
    ? `is a ${typeof value}`
    : undefined
}

/** Whether a parameter is a map of named parameters: a plain object. */
function isNamedParams(value: unknown): value is Record<string, unknown> {
  if (typeof value !== "object" || value === null) {
    return false
  }
  const proto: unknown = Object.getPrototypeOf(value)
  return proto === Object.prototype || proto === null
}
