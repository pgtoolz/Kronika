import assert from "node:assert/strict"
import { createRequire } from "node:module"
import { dirname } from "node:path"
import { fileURLToPath } from "node:url"
import { createElement } from "react"
import { renderToStaticMarkup } from "react-dom/server"
import test from "node:test"

import { build } from "esbuild"

const directory = dirname(fileURLToPath(import.meta.url))
const compiled = await build({
  bundle: true,
  external: ["react", "react-dom", "react/jsx-runtime"],
  format: "cjs",
  platform: "node",
  stdin: {
    contents: 'export { EntityTable } from "../src/entity-table.tsx"',
    loader: "tsx",
    resolveDir: directory,
  },
  write: false,
})
const loaded = { exports: {} }
new Function("module", "exports", "require", compiled.outputFiles[0].text)(loaded, loaded.exports, createRequire(import.meta.url))
const { EntityTable } = loaded.exports

test("entity table renders group prefixes and first-in-group borders from column meta", () => {
  const html = renderToStaticMarkup(createElement(EntityTable, {
    columns: [
      { field: "utime", group: "col.group.cpu", label: "col.utime.label", width: 80 },
      { field: "pid", label: "col.pid.label", width: 80 },
    ],
    contentSized: true,
    empty: "empty",
    label: "Processes",
    locale: "en",
    rows: [],
    t: (key) => key,
  }))
  const headers = [...html.matchAll(/<div[^>]*class="([^"]*)"[^>]*role="columnheader"[^>]*>([\s\S]*?)<\/div>/g)]

  assert.equal(headers.length, 2)
  assert.equal((html.match(/class="entity-col-group"/g) ?? []).length, 1)
  assert.match(headers[0][1], /entity-col-first-in-group/)
  assert.match(headers[0][2], /class="entity-col-group" aria-hidden="true">col\.group\.cpu<\/span>/)
  assert.doesNotMatch(headers[1][1], /entity-col-first-in-group/)
  assert.doesNotMatch(headers[1][2], /entity-col-group/)
})
