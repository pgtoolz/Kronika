import assert from "node:assert/strict"
import { readFile } from "node:fs/promises"
import { createServer } from "node:http"
import test from "node:test"
import { gunzipSync } from "node:zlib"
import { chromium, webkit } from "playwright"
import { AT, answerFixture } from "./compat-fixture.mjs"

for (const [engine, type] of [["chromium", chromium], ["webkit", webkit]]) {
  test(`${engine}: section tabs release their stale scrollport after a window resize`, async () => {
    const artifact = gunzipSync(await readFile(new URL("../kronika-ui.html.gz", import.meta.url)))
    const server = createServer((request, response) => answerFixture(request, response, artifact))
    await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve))
    const origin = `http://127.0.0.1:${server.address().port}`
    const browser = await type.launch({ headless: true, ...(engine === "chromium" && process.env.KRONIKA_CHROMIUM_CHANNEL ? { channel: process.env.KRONIKA_CHROMIUM_CHANNEL } : {}) })
    try {
      const page = await browser.newPage({ viewport: { width: 1440, height: 1000 }, locale: "en-US", timezoneId: "UTC" })
      page.setDefaultTimeout(10_000)
      const errors = []
      page.on("pageerror", (error) => errors.push(error.message))
      await page.goto(`${origin}/?at=${AT}&view=pg.vacuum`)
      const tabs = page.locator(".section-bar__tabs").first()
      await tabs.waitFor()
      await page.waitForFunction(() => document.querySelector(".section-bar__tabs")?.style.overflowX === "visible")

      await page.setViewportSize({ width: 480, height: 700 })
      await page.waitForFunction(() => document.querySelector(".section-bar__tabs")?.style.overflowX === "auto")
      const narrow = await tabs.evaluate((node) => ({ client: node.clientWidth, scroll: node.scrollWidth }))
      assert.ok(narrow.scroll > narrow.client, JSON.stringify(narrow))
      await tabs.evaluate((node) => { node.scrollLeft = node.scrollWidth })

      await page.setViewportSize({ width: 1440, height: 1000 })
      await page.waitForFunction(() => document.querySelector(".section-bar__tabs")?.style.overflowX === "visible")
      const restored = await tabs.evaluate((node) => {
        const outer = node.getBoundingClientRect()
        return {
          left: node.scrollLeft,
          contained: [...node.querySelectorAll("button")].every((button) => {
            const rect = button.getBoundingClientRect()
            return rect.top >= outer.top - 1 && rect.bottom <= outer.bottom + 1
          }),
        }
      })
      assert.deepEqual(restored, { left: 0, contained: true })
      assert.deepEqual(errors, [])
    } finally {
      await browser.close()
      await new Promise((resolve) => server.close(resolve))
    }
  })
}
