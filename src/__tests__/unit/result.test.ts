import { describe, expect, it } from "vitest"

import { err, ok, toRows, unwrap } from "../../result"

describe("unwrap", () => {
  it("returns a success's value", () => {
    expect(unwrap(ok(42))).toBe(42)
  })

  it("throws a failure's error as it is", () => {
    const error = new Error("something went wrong")

    expect(() => unwrap(err(error))).toThrow(error)
  })
})

describe("toRows", () => {
  it("converts array format to row objects", () => {
    const result = {
      columns: ["id", "name", "email"],
      values: [
        [1, "Alice", "alice@example.com"],
        [2, "Bob", "bob@example.com"]
      ]
    }

    const rows = toRows(result)

    expect(rows).toEqual([
      { id: 1, name: "Alice", email: "alice@example.com" },
      { id: 2, name: "Bob", email: "bob@example.com" }
    ])
  })

  it("keeps a __proto__ column as an own property without changing the row's prototype", () => {
    const rows = toRows({
      columns: ["id", "__proto__"],
      values: [
        [1, { role: "admin" }],
        [2, null]
      ]
    })

    expect(Object.getPrototypeOf(rows[0])).toBe(Object.prototype)
    expect(Object.getPrototypeOf(rows[1])).toBe(Object.prototype)
    expect(Object.keys(rows[0])).toEqual(["id", "__proto__"])
    expect(Object.getOwnPropertyDescriptor(rows[0], "__proto__")?.value).toEqual({
      role: "admin"
    })
    expect(rows[0].role).toBeUndefined()
    expect(Object.hasOwn(rows[1], "__proto__")).toBe(true)
    expect(Object.getOwnPropertyDescriptor(rows[1], "__proto__")?.value).toBeNull()
    expect(Object.prototype.hasOwnProperty.call(rows[1], "id")).toBe(true)
  })

  it("returns empty array when values is empty", () => {
    const result = {
      columns: ["id", "name"],
      values: []
    }

    const rows = toRows(result)

    expect(rows).toEqual([])
  })

  it("handles null values", () => {
    const result = {
      columns: ["id", "name"],
      values: [[1, null]]
    }

    const rows = toRows(result)

    expect(rows).toEqual([{ id: 1, name: null }])
  })

  it("handles single column", () => {
    const result = {
      columns: ["count"],
      values: [[42]]
    }

    const rows = toRows(result)

    expect(rows).toEqual([{ count: 42 }])
  })

  it("handles mixed types", () => {
    const result = {
      columns: ["id", "name", "active", "data"],
      values: [[1, "Alice", true, null]]
    }

    const rows = toRows(result)

    expect(rows).toEqual([{ id: 1, name: "Alice", active: true, data: null }])
  })
})
