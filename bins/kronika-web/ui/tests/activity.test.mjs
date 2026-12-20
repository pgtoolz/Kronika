import assert from "node:assert/strict"
import { readFile } from "node:fs/promises"
import test from "node:test"

const source = await readFile(new URL("../src/activity.tsx", import.meta.url), "utf8")

test("collapsed, error and loading ledger states render the activity tile container", async () => {
  const tiles = source.match(/<Tile\n\s+className="activity-block"\n\s+kind="activity"\n\s+label=\{t\(`\$\{keys\.title\}\.title`\)\}\n\s+testid=\{`activity-\$\{section\}`\}/g) ?? []
  assert.equal(tiles.length, 3)
  assert.match(source, /<Tile\n\s+className=\{`activity-block\$\{maximized \? " activity-max" : ""\}`\}\n\s+kind="activity"\n\s+label=\{t\(`\$\{keys\.title\}\.title`\)\}\n\s+testid=\{`activity-\$\{section\}`\}/)
})

test("the toggle button keeps its testid and expanded semantics in every ledger state", async () => {
  assert.equal(source.match(/data-testid="activity-toggle"/g)?.length, 4)
  assert.equal(source.match(/aria-expanded(?:=\{(?:false|open)\})? className="flex cursor-pointer items-center gap-1 border-0 bg-transparent p-0 font-sans text-sm font-medium text-fg2"/g)?.length, 4)
})

test("loading skeleton and error message stay inside the tile body", async () => {
  assert.match(source, /headExtra=\{<span className="font-sans text-xs text-fg4">\{t\("activity\.loading"\)\}<\/span>\}\n\s+>\n\s+<div aria-hidden="true" className="px-3 py-2">\n\s+\{Array\.from\(\{ length: 4 \}/)
  assert.match(source, /<span>\{t\("activity\.error"\)\}<\/span>\n\s+<button[^>]*onClick=\{\(\) => setRevision\(\(current\) => current \+ 1\)\} type="button">\{t\("activity\.retry"\)\}<\/button>/)
})

test("the ready ledger keeps its header extras and the overlay dialog markup", async () => {
  assert.match(source, /headExtra=\{<>\n\s+<LabelHelp[\s\S]*?className="lens-tabs" role="group"/)
  assert.match(source, /className="activity-overlay" data-testid="activity-overlay" role="dialog"/)
})
