import assert from "node:assert/strict"
import { readFile } from "node:fs/promises"
import test from "node:test"

test("entity table renders optional column group prefixes and borders", async () => {
  const source = await readFile(new URL("../src/entity-table.tsx", import.meta.url), "utf8")
  const styles = await readFile(new URL("../src/styles.css", import.meta.url), "utf8")

  assert.match(source, /readonly group\?: string/)
  assert.match(source, /function columnGroup\(meta: unknown\): string \| undefined/)
  assert.match(source, /const group = columnGroup\(header\.column\.columnDef\.meta\)/)
  assert.match(source, /\{group && <span className="entity-col-group" aria-hidden="true">\{t\(group\)\}<\/span>\}/)
  assert.match(source, /columnGroup\(headers\[index - 1\]\?\.column\.columnDef\.meta\)/)
  assert.match(source, /columnGroup\(visibleCells\[index - 1\]\?\.column\.columnDef\.meta\)/)
  assert.equal(source.match(/className="entity-col-group"/g)?.length, 1)
  assert.match(source, /entity-col-first-in-group/)
  assert.match(styles, /\.entity-col-group \{/)
  assert.match(styles, /\.entity-col-first-in-group \{ border-left: 1px solid var\(--color-line-strong\); \}/)
})
