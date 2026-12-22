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
    contents: 'export { Tile } from "../src/tile.tsx"',
    loader: "tsx",
    resolveDir: directory,
  },
  write: false,
})
const loaded = { exports: {} }
new Function("module", "exports", "require", compiled.outputFiles[0].text)(loaded, loaded.exports, createRequire(import.meta.url))
const { Tile } = loaded.exports
const t = (key) => ({ "tile.expand": "Expand", "tile.collapse": "Collapse", "tile.collapsed": "Collapsed" })[key] ?? key

test("Tile renders its header, body and accessible title relationship", () => {
  const markup = renderToStaticMarkup(createElement(Tile, {
    kind: "state",
    title: "CPU",
    sub: "now",
    value: "42",
    testid: "tile-cpu",
    t,
  }, "body child"))

  assert.match(markup, /data-testid="tile-cpu"/)
  assert.match(markup, /<span class="tile__title"[^>]*>CPU<\/span>/)
  assert.match(markup, /<span class="tile__sub">now<\/span>/)
  assert.match(markup, /<span class="tile__value">42<\/span>/)
  assert.match(markup, /<div class="tile__body">body child<\/div>/)
  const titleId = markup.match(/<span class="tile__title" id="([^"]+)"/)?.[1]
  const labelledBy = markup.match(/aria-labelledby="([^"]+)"/)?.[1]
  assert.ok(titleId)
  assert.equal(labelledBy, titleId)
})

test("Tile applies the kind class", () => {
  const markup = renderToStaticMarkup(createElement(Tile, { kind: "chart", title: "CPU", t }))
  assert.match(markup, /class="tile tile--chart"/)
})

test("collapsed Tile keeps its header but does not render children", () => {
  const markup = renderToStaticMarkup(createElement(Tile, {
    kind: "chart",
    title: "CPU",
    value: "42",
    collapsed: true,
    expandable: true,
    t,
  }, "hidden child"))

  assert.match(markup, /class="tile tile--chart tile--collapsed"/)
  assert.match(markup, />CPU<\/span>/)
  assert.match(markup, /<span class="tile__value">42<\/span>/)
  assert.doesNotMatch(markup, /hidden child/)
  assert.match(markup, /aria-label="Collapsed"/)
})

test("expandable Tile exposes expanded state and translated labels", () => {
  const expanded = renderToStaticMarkup(createElement(Tile, {
    kind: "state",
    title: "CPU",
    expandable: true,
    expanded: true,
    onToggle: () => {},
    t,
  }))
  const collapsed = renderToStaticMarkup(createElement(Tile, {
    kind: "state",
    title: "CPU",
    expandable: true,
    expanded: false,
    onToggle: () => {},
    t,
  }))

  assert.match(expanded, /<button type="button" class="tile__expand" aria-expanded="true" aria-label="Collapse">⤢<\/button>/)
  assert.match(collapsed, /<button type="button" class="tile__expand" aria-expanded="false" aria-label="Expand">⤢<\/button>/)
})

test("Tile renders headExtra between the title and actions", () => {
  const markup = renderToStaticMarkup(createElement(Tile, {
    kind: "activity",
    title: "Activity",
    headExtra: createElement("span", { "data-testid": "head-extra" }, "extra"),
    actions: createElement("button", { "data-testid": "head-action" }, "action"),
    t,
  }))
  const title = markup.indexOf('class="tile__title"')
  const extra = markup.indexOf('data-testid="head-extra"')
  const action = markup.indexOf('data-testid="head-action"')
  assert.ok(title >= 0 && title < extra && extra < action, markup)
})

test("Tile applies className and label", () => {
  const markup = renderToStaticMarkup(createElement(Tile, {
    kind: "activity",
    title: "Activity",
    className: "activity-block activity-max",
    label: "Activity label",
    t,
  }))
  assert.match(markup, /class="tile tile--activity activity-block activity-max"/)
  assert.match(markup, /aria-label="Activity label"/)
})

test("Tile renders a ReactNode title inside the labelled title span", () => {
  const markup = renderToStaticMarkup(createElement(Tile, {
    kind: "activity",
    title: createElement("button", { "data-testid": "title-toggle", "aria-expanded": true }, "Activity"),
    t,
  }))
  const titleId = markup.match(/<span class="tile__title" id="([^"]+)"/)?.[1]
  const labelledBy = markup.match(/aria-labelledby="([^"]+)"/)?.[1]
  assert.ok(titleId)
  assert.equal(labelledBy, titleId)
  assert.match(markup, /<span class="tile__title" id="[^"]+"><button(?=[^>]*data-testid="title-toggle")(?=[^>]*aria-expanded="true")[^>]*>Activity<\/button><\/span>/)
})
