import { describe, expect, it } from "vitest"

import { DuplicateColumnError, RqliteError } from "../../errors"
import { toRows, toRowsPaginated } from "../../result"

// qualithm/pm#4897: an unaliased join repeats column names, and a keyed row would keep only the
// last value. `SELECT d.id, s.id, d.name, s.name FROM device d JOIN scope s ...` comes back as:
const join = {
  columns: ["id", "id", "name", "name", "scope_id"],
  values: [[1, 10, "sensor", "lab", 10]]
}

describe("toRows with duplicate column names", () => {
  it("throws a DuplicateColumnError naming every duplicate by default", () => {
    expect(() => toRows(join)).toThrow(DuplicateColumnError)
    try {
      toRows(join)
    } catch (error) {
      expect(DuplicateColumnError.isError(error)).toBe(true)
      expect(RqliteError.isError(error)).toBe(true)
      expect((error as DuplicateColumnError).columns).toEqual(["id", "name"])
      expect((error as Error).message).toBe("duplicate column name id, name in result; alias it")
    }
  })

  it("throws even for a result with no rows", () => {
    expect(() => toRows({ columns: ["id", "id"], values: [] })).toThrow(DuplicateColumnError)
  })

  it("suffixes later duplicates when asked, skipping names already taken", () => {
    const rows = toRows(
      { columns: ["id", "id", "id_2", "id"], values: [[1, 2, 3, 4]] },
      { onDuplicate: "suffix" }
    )
    expect(rows).toEqual([{ id: 1, id_3: 2, id_2: 3, id_4: 4 }])
  })

  it("keeps the last value when asked, as before", () => {
    expect(toRows(join, { onDuplicate: "last" })).toEqual([{ id: 10, name: "lab", scope_id: 10 }])
  })

  it("leaves results without duplicates unchanged", () => {
    expect(toRows({ columns: ["a", "b"], values: [[1, 2]] })).toEqual([{ a: 1, b: 2 }])
  })
})

describe("toRowsPaginated with duplicate column names", () => {
  const page = { rows: join, offset: 0, hasMore: false, pageSize: 10 }

  it("throws by default", () => {
    expect(() => toRowsPaginated(page)).toThrow(DuplicateColumnError)
  })

  it("passes the option through", () => {
    expect(toRowsPaginated(page, { onDuplicate: "suffix" }).rows).toEqual([
      { id: 1, id_2: 10, name: "sensor", name_2: "lab", scope_id: 10 }
    ])
  })
})

describe("DuplicateColumnError.isError", () => {
  it("matches a tagged object from another copy of the package", () => {
    expect(DuplicateColumnError.isError({ tag: "DuplicateColumnError" })).toBe(true)
    expect(DuplicateColumnError.isError(new RqliteError("x"))).toBe(false)
  })
})
