import assert from "node:assert/strict"
import { createRequire } from "node:module"
import { dirname } from "node:path"
import { fileURLToPath } from "node:url"
import test from "node:test"

import { build } from "esbuild"
import { createElement } from "react"
import { renderToStaticMarkup } from "react-dom/server"

const directory = dirname(fileURLToPath(import.meta.url))
const compiled = await build({
  bundle: true,
  external: ["react", "react/jsx-runtime"],
  format: "cjs",
  platform: "node",
  stdin: {
    contents: 'export { ReasonChip } from "../src/reason-chip.tsx"',
    loader: "tsx",
    resolveDir: directory,
  },
  write: false,
})
const loaded = { exports: {} }
new Function("module", "exports", "require", compiled.outputFiles[0].text)(loaded, loaded.exports, createRequire(import.meta.url))
const { ReasonChip } = loaded.exports
const t = (key) => ({ "reason.manual": "manual" })[key] ?? key

test("ReasonChip renders the measure, operator, threshold and variant", () => {
  const markup = renderToStaticMarkup(createElement(ReasonChip, {
    measure: "CPU",
    op: "le",
    threshold: "90%",
    variant: "records",
    t,
  }))
  assert.match(markup, /class="reason-chip"/)
  assert.match(markup, /role="status"/)
  assert.match(markup, /CPU ≤ 90%/)
  assert.match(markup, /→ records/)
})

test("ReasonChip renders the override button and manual marker", () => {
  const markup = renderToStaticMarkup(createElement(ReasonChip, {
    measure: "memory",
    op: "gt",
    threshold: "80%",
    variant: "minutes",
    overrideLabel: "list",
    manual: true,
    t,
  }))
  assert.match(markup, /memory &gt; 80%/)
  assert.match(markup, /<button type="button" class="reason-chip__override">list<\/button>/)
  assert.match(markup, /<span class="reason-chip__manual">manual<\/span>/)
})

test("ReasonChip renders equality with the equals operator", () => {
  const markup = renderToStaticMarkup(createElement(ReasonChip, {
    measure: "requests",
    op: "eq",
    threshold: "12",
    variant: "points",
    t,
  }))
  assert.match(markup, /requests = 12/)
})
