import { RqliteError } from "./errors.js"

/**
 * A number to bind as REAL. A plain whole number such as `3` binds as INTEGER, because JSON has no
 * separate float form; wrap it with {@link real} to send it as `3.0`.
 */
export class SqlReal {
  /** The number to send. */
  readonly value: number

  constructor(value: number) {
    if (!Number.isFinite(value)) {
      throw new RqliteError(`real value must be a finite number, got ${String(value)}`)
    }
    this.value = value
    Object.freeze(this)
  }

  /**
   * The JSON number text, always with a fractional part or exponent.
   * @returns the encoded number
   */
  toJSONText(): string {
    if (Object.is(this.value, -0)) {
      return "-0.0"
    }
    const text = String(this.value)
    return /[.e]/.test(text) ? text : `${text}.0`
  }
}

/**
 * Bind a number as REAL, so `SELECT ? / 2` with `real(3)` returns 1.5.
 * @param value a finite number
 * @returns the wrapped value, accepted as a statement parameter
 * @throws {RqliteError} when the value is NaN or infinite
 */
export function real(value: number): SqlReal {
  return new SqlReal(value)
}
