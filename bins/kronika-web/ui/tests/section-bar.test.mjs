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
    contents: 'export { SectionBar } from "../src/section-bar.tsx"',
    loader: "tsx",
    resolveDir: directory,
  },
  write: false,
})
const loaded = { exports: {} }
new Function("module", "exports", "require", compiled.outputFiles[0].text)(loaded, loaded.exports, createRequire(import.meta.url))
const { SectionBar } = loaded.exports

test("SectionBar renders its title, tabs, counters and group label", () => {
  const markup = renderToStaticMarkup(createElement(SectionBar, {
    title: "Processes",
    tabs: createElement("button", { type: "button" }, "Tree"),
    counters: createElement("span", null, "12 processes"),
    testid: "processes-section",
  }, "extra child"))

  assert.match(markup, /<div class="section-bar" role="group" aria-label="Processes" data-testid="processes-section">/)
  assert.match(markup, /<span class="section-bar__title">Processes<\/span>/)
  assert.match(markup, /<div class="section-bar__tabs"><button type="button">Tree<\/button><\/div>/)
  assert.match(markup, /extra child/)
  assert.match(markup, /<span class="section-bar__counters"><span>12 processes<\/span><\/span>/)
})

test("SectionBar preserves the active tab aria attributes supplied by callers", () => {
  const markup = renderToStaticMarkup(createElement(SectionBar, {
    title: "PostgreSQL",
    tabs: createElement("div", null,
      createElement("button", { "aria-pressed": true, type: "button" }, "Tree"),
      createElement("button", { "aria-current": "page", type: "button" }, "Overview"),
    ),
  }))

  assert.match(markup, /aria-pressed="true"/)
  assert.match(markup, /aria-current="page"/)
})

test("SectionBar renders the reason node between the tabs and the counters", () => {
  const markup = renderToStaticMarkup(createElement(SectionBar, {
    title: "Processes",
    tabs: createElement("button", { type: "button" }, "Tree"),
    counters: createElement("span", null, "12 processes"),
    reason: createElement("span", { className: "reason-chip" }, "5 rows"),
    testid: "processes-section",
  }, "extra child"))

  const tabs = markup.indexOf("section-bar__tabs")
  const reason = markup.indexOf("reason-chip")
  const child = markup.indexOf("extra child")
  const counters = markup.indexOf("section-bar__counters")
  assert.ok(tabs >= 0 && tabs < reason)
  assert.ok(reason < child)
  assert.ok(child < counters)
})
