import assert from "node:assert/strict"
import test from "node:test"
import { importModule } from "./import-module.mjs"
import { readStyles } from "./ui-source.mjs"

const helpers = await importModule('export { clampHeight, defaultInspectorHeight, loadInspectorHeight } from "../src/inspector.tsx"')
const storageWith = (value) => ({ getItem: () => value })

test("inspector height clamps to 180..560 and matches the CSS default before resize", () => {
  assert.equal(helpers.clampHeight(100), 180)
  assert.equal(helpers.clampHeight(321.6), 322)
  assert.equal(helpers.clampHeight(900), 560)
  assert.equal(helpers.clampHeight(560, 300), 300)
  assert.equal(helpers.clampHeight(100, 300), 180)
  assert.equal(helpers.defaultInspectorHeight(720), 218)
  assert.equal(helpers.defaultInspectorHeight(900), 234)
  assert.equal(helpers.defaultInspectorHeight(1600), 300)
})

test("loadInspectorHeight reads stored height with fallback to viewport default", () => {
  assert.equal(helpers.loadInspectorHeight(storageWith("410"), 234), 410)
  assert.equal(helpers.loadInspectorHeight(storageWith("50"), 234), 180)
  assert.equal(helpers.loadInspectorHeight(storageWith("9999"), 234), 560)
  assert.equal(helpers.loadInspectorHeight(storageWith(null), 234), 234)
  assert.equal(helpers.loadInspectorHeight(storageWith("abc"), 250), 250)
  assert.equal(helpers.loadInspectorHeight({ getItem: () => { throw new Error("denied") } }, 240), 240)
})

test("bottom-dock exposes a horizontal height separator and persists its size", async () => {
  const styles = await readStyles()
  assert.match(styles, /\.inspector\[data-dock=bottom\] \{ flex: 0 0 var\(--inspector-height/)
  assert.match(styles, /@media \(min-width: 1001px\) \{[\s\S]*?\.inspector\[data-dock=bottom\] \.inspector-hsplitter \{ display: block; \}/)
  assert.match(styles, /\.inspector-hsplitter \{[^}]*touch-action: none;/s)
  assert.match(styles, /\.inspector-maximized \.inspector-hsplitter \{ display: none; \}/)
  const coarse = styles.slice(styles.lastIndexOf("@media (hover: none), (pointer: coarse) {"))
  assert.match(coarse, /\.inspector-hsplitter \{ touch-action: none; height: 16px; top: -8px; \}/)
  // Pressed controls in the top bar must meet WCAG AA on the tinted background in light theme.
  assert.match(styles, /\.locale-switch > button\[aria-pressed="true"\], \.top-actions \[aria-pressed="true"\] \{[^}]*color: var\(--color-accent3\);/)
})
