import { type RqliteClientError, RqliteError } from "../errors"
import { err, ok, type Result } from "../result"

/**
 * Wait for a client call and hand back what it resolved to or the typed error it threw, so a test can
 * look at either without a `try`.
 *
 * @param call the pending call
 * @returns the value or the error
 * @throws anything that isn't a typed client error
 */
export async function settle<T>(call: Promise<T>): Promise<Result<T, RqliteClientError>> {
  try {
    return ok(await call)
  } catch (error) {
    if (error instanceof RqliteError) {
      return err(error as RqliteClientError)
    }
    throw error
  }
}

/** Whether a settled call succeeded. */
export function isOk<T, E>(
  result: Result<T, E>
): result is { readonly ok: true; readonly value: T } {
  return result.ok
}

/** Whether a settled call failed. */
export function isErr<T, E>(
  result: Result<T, E>
): result is { readonly ok: false; readonly error: E } {
  return !result.ok
}
