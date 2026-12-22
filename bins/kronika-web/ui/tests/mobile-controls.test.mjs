import assert from "node:assert/strict"
import test from "node:test"
import { createElement } from "react"
import { renderToStaticMarkup } from "react-dom/server"
import { importModule } from "./import-module.mjs"

const lucideStub = { name: "lucide-stub", setup(build) {
  build.onResolve({ filter: /^lucide-react$/ }, () => ({ path: "lucide", namespace: "test" }))
  build.onLoad({ filter: /.*/, namespace: "test" }, () => ({ contents: "export const ChartLine = () => null; export const Search = () => null; export const X = () => null;" }))
} }
const { MobileControls } = await importModule('export { MobileControls } from "../src/mobile-controls.tsx";', { plugins: [lucideStub] })

const props = { filtered: false, onOpenChart() {}, onSearch() {}, searchOpen: false, t: (key) => key }

test("mobile controls expose a disk device only when one is selected", () => {
  const withDisk = renderToStaticMarkup(createElement(MobileControls, { ...props, disk: { label: "sda", onOpen() {} } }))
  assert.match(withDisk, /data-testid="timeline-disk-detail-mobile"/)
  assert.match(withDisk, /sda ↗/)
  const withoutDisk = renderToStaticMarkup(createElement(MobileControls, props))
  assert.doesNotMatch(withoutDisk, /timeline-disk-detail-mobile/)
})
