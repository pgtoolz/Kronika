import assert from "node:assert/strict"
import { mkdir, mkdtemp, readFile } from "node:fs/promises"
import { createServer } from "node:http"
import { tmpdir } from "node:os"
import { join } from "node:path"
import test from "node:test"
import { gunzipSync } from "node:zlib"
import {
  answerInstanceLabel,
  answerSession,
  ARTIFACT,
  AT,
  browserDebugPort,
  browserIsAuthenticated,
  cdpSession,
  clickCenter,
  controlKey,
  delay,
  enablePage,
  HOUR,
  HOUR_US,
  launchBrowser,
  ndjson,
  pageSocket,
  pasteClipboard,
  removeBrowserProfile,
  requestRecord,
  SEGMENT,
  SESSION_COOKIE,
  stopBrowser,
  switchZone,
  trackPage,
  unauthorized,
  waitForRequests,
} from "./artifact-browser.mjs"
import { settleLayout } from "./artifact-geometry.mjs"
import { answerProcessHeatmap, snapshotRecords, timelineRecords } from "./artifact-records.mjs"
import { processSummaryRecords } from "./artifact-system-records.mjs"

test("the MCP drawer copies exactly through real legacy behavior and restores modal focus", { timeout: 60_000 }, async () => {
  const html = gunzipSync(await readFile(ARTIFACT))
  const requests = []
  const authState = { valid: true }
  const page = { errors: [], external: [], responses: [] }
  const server = createServer((request, response) => {
    const url = new URL(request.url ?? "/", "http://127.0.0.1")
    requests.push(requestRecord(request, url))
    if (url.pathname === "/") {
      response.writeHead(200, { "Content-Type": "text/html; charset=utf-8" })
      response.end(html)
      return
    }
    if (url.pathname === "/auth/session") return answerSession(request, response, authState)
    if (url.pathname.startsWith("/api/") && !browserIsAuthenticated(request, authState)) return unauthorized(response)
    if (url.pathname === "/api/instance-label") {
      response.writeHead(200, { "Content-Type": "application/json" })
      response.end('{"database":"artifact_db"}')
      return
    }
    if (url.pathname === "/api/mcp-access") {
      response.writeHead(200, { "Content-Type": "application/json" })
      response.end('{"authorization":null}')
      return
    }
    if (url.pathname === "/api/hour") {
      if (url.searchParams.get("section") === "os_process_summary") return ndjson(response, processSummaryRecords(HOUR, 3, 80))
      return ndjson(response, timelineRecords(HOUR, true))
    }
    if (url.pathname === `/api/segments/${SEGMENT}/snapshot`) return ndjson(response, snapshotRecords())
    // The activity map opens by itself when the table overflows into groups, so it asks for its heatmap.
    if (url.pathname === "/api/heatmap") return answerProcessHeatmap(url, response)
    response.writeHead(404)
    response.end()
  })
  await new Promise((resolve, reject) => {
    server.once("error", reject)
    server.listen(0, "127.0.0.1", resolve)
  })
  const address = server.address()
  if (address === null || typeof address === "string") throw new Error("MCP modal server has no TCP address")
  const origin = `http://clipboard.test:${address.port}`
  const profile = await mkdtemp(join(tmpdir(), "b-"))
  const browser = launchBrowser(profile, ["--host-resolver-rules=MAP clipboard.test 127.0.0.1", "--no-proxy-server"])
  let socket
  try {
    const debugPort = await browserDebugPort(profile, browser)
    socket = await pageSocket(debugPort)
    const cdp = cdpSession(socket)
    trackPage(socket, origin, page)
    await enablePage(cdp)
    await cdp.send("Network.setCookie", {
      name: "kronika_session",
      url: origin,
      value: SESSION_COOKIE.slice(SESSION_COOKIE.indexOf("=") + 1),
    })
    await cdp.send("Page.navigate", { url: `${origin}/?at=${AT}&lens=disk` })
    await cdp.waitFor(`document.querySelectorAll('[data-testid="process-table"] .entity-row').length > 10`, "the Process table behind the MCP modal", 15_000)
    assert.equal(requests.filter(({ path }) => path === "/api/mcp-access").length, 0)
    assert.deepEqual(await cdp.evaluate(`({ clipboard: typeof navigator.clipboard, secure: isSecureContext })`), { clipboard: "undefined", secure: false })

    for (const locale of ["ru", "en"]) {
      await cdp.evaluate(`document.querySelector('[data-testid="locale-${locale}"]').click()`)
      await cdp.waitFor(`document.documentElement.lang === ${JSON.stringify(locale)}`, `${locale} MCP locale`)
      for (const viewport of [{ height: 800, width: 360 }, { height: 900, width: 1280 }]) {
        await cdp.send("Emulation.setDeviceMetricsOverride", { deviceScaleFactor: 1, height: viewport.height, mobile: false, width: viewport.width })
        await settleLayout(cdp)
        const openedBefore = requests.filter(({ path }) => path === "/api/mcp-access").length
        await cdp.evaluate(`document.querySelector('[data-testid="mcp-trigger"]').focus({ preventScroll: true })`)
        await cdp.send("Input.dispatchKeyEvent", { type: "keyDown", key: "Enter", code: "Enter", nativeVirtualKeyCode: 13, text: "\r", unmodifiedText: "\r", windowsVirtualKeyCode: 13 })
        await cdp.send("Input.dispatchKeyEvent", { type: "keyUp", key: "Enter", code: "Enter", nativeVirtualKeyCode: 13, windowsVirtualKeyCode: 13 })
        await cdp.waitFor(`document.querySelector('[data-testid="mcp-panel"]')?.matches(':modal') === true`, `${locale} ${viewport.width}px modal MCP drawer`)
        await waitForRequests(() => requests.filter(({ path }) => path === "/api/mcp-access").length === openedBefore + 1)
        const geometry = await cdp.evaluate(`(() => {
          const dialog = document.querySelector('[data-testid="mcp-panel"]')
          const bounds = dialog.getBoundingClientRect()
          const title = document.getElementById(dialog.getAttribute("aria-labelledby"))
          return {
            activeInside: dialog.contains(document.activeElement),
            activeIsClose: document.activeElement === dialog.querySelector("button"),
            ariaModal: dialog.getAttribute("aria-modal"),
            bottom: bounds.bottom,
            documentOverflow: document.documentElement.scrollWidth > document.documentElement.clientWidth,
            height: bounds.height,
            labelled: title !== null && title.textContent.trim() !== "",
            left: bounds.left,
            modal: dialog.matches(":modal"),
            right: bounds.right,
            role: dialog.getAttribute("role"),
            top: bounds.top,
            viewport: { height: innerHeight, width: innerWidth },
            width: bounds.width,
          }
        })()`)
        assert.equal(geometry.modal, true, `${locale} ${viewport.width}: ${JSON.stringify(geometry)}`)
        assert.equal(geometry.ariaModal, "true", `${locale} ${viewport.width}: ${JSON.stringify(geometry)}`)
        assert.equal(geometry.role, "dialog", `${locale} ${viewport.width}: ${JSON.stringify(geometry)}`)
        assert.equal(geometry.labelled, true, `${locale} ${viewport.width}: ${JSON.stringify(geometry)}`)
        assert.equal(geometry.activeInside, true, `${locale} ${viewport.width}: ${JSON.stringify(geometry)}`)
        assert.equal(geometry.activeIsClose, true, `${locale} ${viewport.width}: ${JSON.stringify(geometry)}`)
        assert.equal(geometry.documentOverflow, false, `${locale} ${viewport.width}: ${JSON.stringify(geometry)}`)
        assert.ok(geometry.left >= -1 && geometry.right <= geometry.viewport.width + 1, `${locale} ${viewport.width}: ${JSON.stringify(geometry)}`)
        assert.ok(Math.abs(geometry.top) <= 1 && Math.abs(geometry.bottom - geometry.viewport.height) <= 1, `${locale} ${viewport.width}: ${JSON.stringify(geometry)}`)

        assert.equal(await cdp.evaluate(`(() => { document.querySelector('[data-testid="mcp-trigger"]').focus(); return document.querySelector('[data-testid="mcp-panel"]').contains(document.activeElement) })()`), true, `${locale} ${viewport.width}px outside focus rejection`)
        await cdp.send("Input.dispatchKeyEvent", { type: "keyDown", key: "Tab", code: "Tab", windowsVirtualKeyCode: 9 })
        await cdp.send("Input.dispatchKeyEvent", { type: "keyUp", key: "Tab", code: "Tab", windowsVirtualKeyCode: 9 })
        assert.equal(await cdp.evaluate(`document.querySelector('[data-testid="mcp-panel"]').contains(document.activeElement)`), true, `${locale} ${viewport.width}px Tab containment`)
        await cdp.send("Input.dispatchKeyEvent", { type: "keyDown", key: "Tab", code: "Tab", modifiers: 8, windowsVirtualKeyCode: 9 })
        await cdp.send("Input.dispatchKeyEvent", { type: "keyUp", key: "Tab", code: "Tab", modifiers: 8, windowsVirtualKeyCode: 9 })
        assert.equal(await cdp.evaluate(`document.querySelector('[data-testid="mcp-panel"]').contains(document.activeElement)`), true, `${locale} ${viewport.width}px Shift-Tab containment`)

        const copyMode = locale === "ru" && viewport.width === 360
          ? "legacy"
          : locale === "ru" && viewport.width === 1280
            ? "blocked"
          : locale === "en" && viewport.width === 1280
              ? "legacy"
              : null
        if (copyMode !== null) {
          await cdp.evaluate(`document.querySelector('[data-testid="mcp-tab-codex"]').click()`)
          await cdp.waitFor(`document.querySelector('[data-testid="mcp-panel"] pre') !== null`, `${copyMode} Codex prompt`)
          const setup = await cdp.evaluate(`(() => {
            const prompt = document.querySelector('[data-testid="mcp-panel"] pre').textContent
            globalThis.__copyEvent = null
            globalThis.__copyObserver = (event) => {
              globalThis.__copyEvent = {
                activeIsTarget: document.activeElement === event.target,
                defaultPrevented: event.defaultPrevented,
                targetIsTextarea: event.target instanceof HTMLTextAreaElement,
                text: event.clipboardData?.getData("text/plain") ?? null,
                trusted: event.isTrusted,
              }
            }
            document.addEventListener("copy", globalThis.__copyObserver, { once: true })
            ${copyMode === "blocked" ? `Object.defineProperty(document, "execCommand", { configurable: true, value: () => false })` : ""}
            return { prompt }
          })()`)
          const copySelector = '[data-testid="mcp-panel"] button[aria-label$="Codex CLI"]'
          await clickCenter(cdp, copySelector)
          if (copyMode === "blocked") {
            await cdp.waitFor(`document.querySelector('[data-testid="manual-copy-fallback"]') !== null`, "the selected-text manual fallback")
          } else {
            await cdp.waitFor(`document.querySelector(${JSON.stringify(copySelector)}).textContent.trim() === ${JSON.stringify(locale === "ru" ? "Скопировано" : "Copied")}`, `${copyMode} exact copied state`)
          }
          const outcome = await cdp.evaluate(`(async () => {
            ${copyMode === "blocked" ? "delete document.execCommand" : ""}
            if (${JSON.stringify(copyMode)} !== "blocked") document.removeEventListener("copy", globalThis.__copyObserver)
            const area = document.querySelector('[data-testid="manual-copy-text"]')
            const fallback = document.querySelector('[data-testid="manual-copy-fallback"]')
            const button = document.querySelector(${JSON.stringify(copySelector)})
            const fallbackBounds = fallback?.getBoundingClientRect() ?? null
            return {
              activeIsArea: document.activeElement === area,
              activeIsButton: document.activeElement === button,
              buttonText: button.textContent.trim(),
              copyEvent: globalThis.__copyEvent,
              fallbackInsideModal: fallback === null ? null : document.querySelector('[data-testid="mcp-panel"]').contains(fallback),
              fallbackVisible: fallbackBounds === null ? null : fallbackBounds.width > 0 && fallbackBounds.height > 0
                && fallbackBounds.left >= 0 && fallbackBounds.right <= innerWidth
                && fallbackBounds.top >= 0 && fallbackBounds.bottom <= innerHeight,
              instruction: fallback?.querySelector('[role="alert"]')?.textContent ?? null,
              readOnly: area?.readOnly ?? null,
              selected: area === null ? null : area.value.slice(area.selectionStart, area.selectionEnd),
              selectionEnd: area?.selectionEnd ?? null,
              selectionStart: area?.selectionStart ?? null,
              value: area?.value ?? null,
            }
          })()`)
          if (copyMode === "blocked") {
            assert.equal(outcome.copyEvent, null, JSON.stringify(outcome))
            assert.equal(outcome.buttonText, locale === "ru" ? "Копировать" : "Copy", JSON.stringify(outcome))
            assert.equal(outcome.fallbackInsideModal, true, JSON.stringify(outcome))
            assert.equal(outcome.fallbackVisible, true, JSON.stringify(outcome))
            assert.match(outcome.instruction, /Ctrl\+C/)
            assert.equal(outcome.readOnly, true, JSON.stringify(outcome))
            assert.equal(outcome.activeIsArea, true, JSON.stringify(outcome))
            assert.equal(outcome.value, setup.prompt)
            assert.equal(outcome.selected, setup.prompt)
            assert.equal(outcome.selectionStart, 0)
            assert.equal(outcome.selectionEnd, setup.prompt.length)
            await controlKey(cdp, "c", "KeyC", 67)
            const manualCopy = await cdp.evaluate(`(() => {
              document.removeEventListener("copy", globalThis.__copyObserver)
              return globalThis.__copyEvent
            })()`)
            assert.deepEqual(manualCopy, {
              activeIsTarget: true,
              defaultPrevented: false,
              targetIsTextarea: true,
              text: "",
              trusted: true,
            })
            assert.equal(await pasteClipboard(cdp), setup.prompt)
          } else {
            assert.deepEqual(outcome.copyEvent, {
              activeIsTarget: true,
              defaultPrevented: true,
              targetIsTextarea: true,
              text: setup.prompt,
              trusted: true,
            })
            assert.equal(outcome.activeIsButton, true, JSON.stringify(outcome))
            assert.equal(outcome.fallbackInsideModal, null, JSON.stringify(outcome))
            assert.equal(await pasteClipboard(cdp), setup.prompt)
          }
        }
        await cdp.send("Input.dispatchKeyEvent", { type: "keyDown", key: "Escape", code: "Escape", windowsVirtualKeyCode: 27 })
        await cdp.send("Input.dispatchKeyEvent", { type: "keyUp", key: "Escape", code: "Escape", windowsVirtualKeyCode: 27 })
        await cdp.waitFor(`document.querySelector('[data-testid="mcp-panel"]') === null`, `${locale} ${viewport.width}px MCP Escape`)
        await cdp.waitFor(`document.activeElement === document.querySelector('[data-testid="mcp-trigger"]')`, `${locale} ${viewport.width}px MCP opener restore`)
        assert.equal(requests.filter(({ path }) => path === "/api/mcp-access").length, openedBefore + 1)
      }
    }
    assert.equal(requests.filter(({ path }) => path === "/api/mcp-access").length, 4)
    assert.deepEqual(page.errors, [])
    assert.deepEqual(page.external, [])
  } finally {
    socket?.close()
    await stopBrowser(browser)
    await new Promise((resolve) => server.close(resolve))
    await removeBrowserProfile(profile)
  }
})

test("the Export dialog selects a range on the timeline and reports its transfer as facts", { timeout: 180_000 }, async () => {
  const html = gunzipSync(await readFile(ARTIFACT))
  const authState = { valid: true }
  const exportFilename = "kronika-2026-08-13-182958-2026-08-13-183001-utc.html"
  const exportChunks = [
    "<!doctype html><title>Kronika export artifact</title><main>",
    "x".repeat(4_096),
    "y".repeat(8_192) + "</main>",
  ]
  const exportHtml = exportChunks.join("")
  const exportRequests = []
  const exportPlans = []
  const heldExports = []
  let dropExports = false
  const page = { errors: [], external: [], responses: [] }
  const server = createServer((request, response) => {
    const url = new URL(request.url ?? "/", "http://127.0.0.1")
    if (url.pathname === "/") {
      response.writeHead(200, { "Content-Type": "text/html; charset=utf-8" })
      response.end(html)
      return
    }
    if (url.pathname === "/auth/session") return answerSession(request, response, authState)
    if (url.pathname.startsWith("/api/") && !browserIsAuthenticated(request, authState)) return unauthorized(response)
    if (url.pathname === "/api/instance-label") return answerInstanceLabel(response)
    if (url.pathname === "/api/export") {
      exportRequests.push({ ...requestRecord(request, url), accept: request.headers.accept ?? null })
      if (dropExports) {
        response.destroy()
        return
      }
      const plan = exportPlans.shift()
      if (plan === "stream") {
        heldExports.push(response)
        return
      }
      if (plan === "busy") {
        response.writeHead(503, { "Cache-Control": "no-store", "Content-Type": "application/json" })
        response.end('{"error":"export_busy"}')
        return
      }
      response.writeHead(500, { "Cache-Control": "no-store", "Content-Type": "application/json" })
      response.end('{"error":"export_failed"}')
      return
    }
    if (url.pathname === "/api/hour") {
      const hour = Number(url.searchParams.get("from") ?? HOUR)
      if (url.searchParams.get("section") === "os_process_summary") return ndjson(response, processSummaryRecords(hour, 3, 80))
      return ndjson(response, timelineRecords(hour, true))
    }
    if (url.pathname === `/api/segments/${SEGMENT}/snapshot`) return ndjson(response, snapshotRecords())
    response.writeHead(404)
    response.end()
  })
  await new Promise((resolve, reject) => {
    server.once("error", reject)
    server.listen(0, "127.0.0.1", resolve)
  })
  const address = server.address()
  if (address === null || typeof address === "string") throw new Error("export browser server has no TCP address")
  const origin = `http://127.0.0.1:${address.port}`
  const profile = await mkdtemp(join(tmpdir(), "b-"))
  const downloadDirectory = join(profile, "downloads")
  await mkdir(downloadDirectory)
  const browser = launchBrowser(profile)
  let socket
  try {
    const debugPort = await browserDebugPort(profile, browser)
    socket = await pageSocket(debugPort)
    const cdp = cdpSession(socket)
    trackPage(socket, origin, page)
    await enablePage(cdp)
    await cdp.send("Emulation.setTimezoneOverride", { timezoneId: "Asia/Kolkata" })
    await cdp.send("Page.setDownloadBehavior", { behavior: "allow", downloadPath: downloadDirectory })
    await cdp.send("Network.setCookie", {
      name: "kronika_session",
      url: origin,
      value: SESSION_COOKIE.slice(SESSION_COOKIE.indexOf("=") + 1),
    })
    await cdp.send("Page.navigate", { url: `${origin}/?at=${AT}&lens=disk` })
    await cdp.waitFor(`document.querySelector('[data-testid="export-trigger"]:not(:disabled)') !== null`, "the Export action", 15_000)
    await cdp.waitFor(`document.querySelector('[data-testid="hour-timeline"] .u-over') !== null
      && document.querySelector('[data-testid="process-table"] .entity-row') !== null`, "the interactive timeline and process table", 15_000)

    const HOUR_SECOND = HOUR / 1_000_000
    const CURSOR_SECOND = AT / 1_000_000
    // Touch emulation is only switched on, for the phone width at the end:
    // switching it off again would leave the page without hover semantics.
    const setViewport = async (width) => {
      await cdp.send("Emulation.setDeviceMetricsOverride", { deviceScaleFactor: 1, height: 800, mobile: false, width })
      if (width === 360) await cdp.send("Emulation.setTouchEmulationEnabled", { enabled: true, maxTouchPoints: 1 })
      await settleLayout(cdp)
    }
    const setLocale = async (locale) => {
      await cdp.evaluate(`document.querySelector('[data-testid="locale-${locale}"]').click()`)
      await cdp.waitFor(`document.documentElement.lang === ${JSON.stringify(locale)}`, `${locale} locale`)
    }
    const openDialog = async () => {
      await clickCenter(cdp, '[data-testid="export-trigger"]')
      await cdp.waitFor(`document.querySelector('[data-testid="export-dialog"]') !== null`, "the Export dialog")
      await settleLayout(cdp)
    }
    const pressEscape = async () => {
      await cdp.send("Input.dispatchKeyEvent", { type: "keyDown", key: "Escape", code: "Escape", windowsVirtualKeyCode: 27 })
      await cdp.send("Input.dispatchKeyEvent", { type: "keyUp", key: "Escape", code: "Escape", windowsVirtualKeyCode: 27 })
    }
    const closeIdleDialog = async () => {
      await pressEscape()
      await cdp.waitFor(`document.querySelector('[data-testid="export-dialog"]') === null`, "idle Export close")
      await cdp.waitFor(`document.activeElement === document.querySelector('[data-testid="export-trigger"]')`, "Export trigger focus")
    }
    const typeClock = async (selector, value) => {
      await clickCenter(cdp, selector)
      await controlKey(cdp, "a", "KeyA", 65)
      await cdp.send("Input.insertText", { text: value })
      await cdp.waitFor(`document.querySelector(${JSON.stringify(selector)}).value === ${JSON.stringify(value)}`, `${selector} value`)
    }
    const dialogState = () => cdp.evaluate(`(() => {
      const dialog = document.querySelector('[data-testid="export-dialog"]')
      const shell = document.querySelector('.timeline-shell')
      return {
        from: dialog?.dataset.rangeFrom ?? null,
        to: dialog?.dataset.rangeTo ?? null,
        phase: dialog?.dataset.phase ?? null,
        preset: [...document.querySelectorAll('[data-testid^="export-preset-"]')].find((node) => node.getAttribute("aria-pressed") === "true")?.dataset.testid ?? null,
        shown: { from: shell?.dataset.exportFrom ?? null, to: shell?.dataset.exportTo ?? null },
        duration: document.querySelector('[data-testid="export-duration"]')?.textContent ?? null,
        filename: document.querySelector('[data-testid="export-filename"]')?.textContent ?? null,
        coverage: document.querySelector('[data-testid="export-coverage"]')?.textContent ?? null,
        status: document.querySelector('[data-testid="export-status"]')?.textContent.trim() ?? null,
        submitDisabled: document.querySelector('[data-testid="export-submit"]')?.disabled ?? null,
        closeDisabled: document.querySelector('[data-testid="export-close"]')?.disabled ?? null,
        expanded: document.querySelector('[data-testid="export-trigger"]')?.getAttribute("aria-expanded"),
      }
    })()`)

    await setLocale("en")
    await setViewport(1280)
    await openDialog()
    // A modal dialog inside the viewport over a scrim; the whole hour is the selection drawn on the timeline behind it.
    const opened = await dialogState()
    assert.deepEqual({ ...opened, coverage: undefined, duration: undefined }, {
      from: String(HOUR_SECOND), to: String(HOUR_SECOND + 3_599), phase: "idle", preset: "export-preset-hour",
      shown: { from: String(HOUR), to: String(HOUR + HOUR_US) },
      filename: "kronika-2026-08-13-050000-2026-08-13-055959-utc.html",
      status: "", submitDisabled: false, closeDisabled: false, expanded: "true",
      coverage: undefined, duration: undefined,
    }, JSON.stringify(opened))
    assert.equal(opened.duration, "1\u00a0h", JSON.stringify(opened))
    assert.equal(opened.coverage, null, "export shows the selected duration and filename without a collection-quality tally")
    const placement = await cdp.evaluate(`(() => {
      const node = document.querySelector('[data-testid="export-dialog"]')
      const rect = node.getBoundingClientRect()
      return { top: rect.top, bottom: rect.bottom, left: rect.left, right: rect.right, viewport: { height: innerHeight, width: innerWidth }, modal: node.getAttribute("aria-modal"), scrim: document.querySelector('[data-testid="export-scrim"]') !== null, overflow: document.documentElement.scrollWidth > document.documentElement.clientWidth, active: document.activeElement?.dataset.testid ?? null }
    })()`)
    assert.ok(placement.top >= 60 && placement.bottom <= placement.viewport.height && Math.abs(placement.left - (placement.viewport.width - placement.right)) <= 2, JSON.stringify(placement))
    assert.deepEqual([placement.modal, placement.scrim, placement.overflow, placement.active], ["true", true, false, "export-preset-hour"], JSON.stringify(placement))

    // Presets read the cursor; shifting by an hour leaves the timeline, which then shows no selection.
    await clickCenter(cdp, '[data-testid="export-preset-around5"]')
    await cdp.waitFor(`document.querySelector('[data-testid="export-dialog"]').dataset.rangeFrom === "${CURSOR_SECOND - 300}"`, "the five-minute window")
    let state = await dialogState()
    assert.deepEqual([state.to, state.preset, state.shown, state.duration], [String(CURSOR_SECOND + 299), "export-preset-around5", { from: String(AT - 300_000_000), to: String(AT + 300_000_000) }, "10 min"], JSON.stringify(state))
    await clickCenter(cdp, '[data-testid="export-shift-back"]')
    await cdp.waitFor(`document.querySelector('[data-testid="export-dialog"]').dataset.rangeFrom === "${CURSOR_SECOND - 3_900}"`, "the shifted window")
    state = await dialogState()
    assert.deepEqual([state.preset, state.shown], [null, { from: null, to: null }], JSON.stringify(state))
    await clickCenter(cdp, '[data-testid="export-shift-forward"]')
    await cdp.waitFor(`document.querySelector('[data-testid="export-dialog"]').dataset.rangeFrom === "${CURSOR_SECOND - 300}"`, "the window back on the hour")

    // Exact seconds are one editable line in the shown zone; the seconds sent never change with the zone.
    await switchZone(cdp, "utc")
    await cdp.waitFor(`document.querySelector('[data-testid="export-from"]').value === "05:25:00"`, "UTC clocks")
    await typeClock('[data-testid="export-from"]', "05:10:00")
    await typeClock('[data-testid="export-to"]', "05:20:30")
    await cdp.waitFor(`document.querySelector('[data-testid="export-dialog"]').dataset.rangeTo === "${HOUR_SECOND + 1_230}"`, "the typed end")
    state = await dialogState()
    assert.deepEqual([state.from, state.to, state.duration], [String(HOUR_SECOND + 600), String(HOUR_SECOND + 1_230), "10 min 31 s"], JSON.stringify(state))
    await switchZone(cdp, "browser")
    await cdp.waitFor(`document.querySelector('[data-testid="export-from"]').value === "10:40:00"`, "Kolkata clocks")
    assert.deepEqual([(await dialogState()).from, (await dialogState()).to], [String(HOUR_SECOND + 600), String(HOUR_SECOND + 1_230)])
    await typeClock('[data-testid="export-to"]', "25:00:00")
    await cdp.waitFor(`document.querySelector('[data-testid="export-to"]').getAttribute("aria-invalid") === "true"`, "the invalid clock")
    state = await dialogState()
    assert.deepEqual([state.status, state.submitDisabled, state.to], ["Time as HH:mm:ss", true, String(HOUR_SECOND + 1_230)], JSON.stringify(state))
    await typeClock('[data-testid="export-to"]', "10:35:00")
    await cdp.waitFor(`document.querySelector('[data-testid="export-status"]').textContent.trim() === "Start is later than end"`, "the order error")
    assert.equal((await dialogState()).submitDisabled, true)
    await clickCenter(cdp, '[data-testid="export-preset-hour"]')
    await cdp.waitFor(`document.querySelector('[data-testid="export-dialog"]').dataset.rangeFrom === "${HOUR_SECOND}" && document.querySelector('[data-testid="export-status"]').textContent.trim() === ""`, "the hour restored")

    // The day picker offers only days that hold recordings.
    await clickCenter(cdp, '[data-testid="export-from-day"]')
    await cdp.waitFor(`document.querySelector('[data-testid="export-day-grid"]') !== null`, "the day picker")
    const days = await cdp.evaluate(`(() => {
      const nodes = [...document.querySelectorAll('[data-testid="export-day"]')]
      return {
        pressed: nodes.filter((node) => node.getAttribute("aria-pressed") === "true").map((node) => node.dataset.day),
        enabled: nodes.filter((node) => !node.disabled).map((node) => node.dataset.day),
        disabled: nodes.filter((node) => node.disabled).length,
        month: document.querySelector('[data-testid="export-day-month"]').textContent,
      }
    })()`)
    assert.deepEqual(days.pressed, ["2026-08-13"], JSON.stringify(days))
    assert.ok(days.enabled.includes("2026-08-13") && days.disabled > 0 && days.enabled.every((day) => !day.startsWith("2026-08-2")), JSON.stringify(days))
    await clickCenter(cdp, '[data-testid="export-day"][data-day="2026-08-13"]')
    await cdp.waitFor(`document.querySelector('[data-testid="export-day-grid"]') === null`, "the day picker closed")
    assert.equal((await dialogState()).from, String(HOUR_SECOND))

    exportPlans.push("busy")
    const requestsBeforeBusy = exportRequests.length
    await clickCenter(cdp, '[data-testid="export-submit"]')
    await cdp.waitFor(`document.querySelector('[data-testid="export-status"]').textContent.trim() === "The server is already preparing another export, try again shortly"`, "the busy server")
    assert.equal(exportRequests.length, requestsBeforeBusy + 1)
    assert.equal(exportRequests.at(-1).query, `?from=${HOUR_SECOND}&to=${HOUR_SECOND + 3_599}`)
    assert.equal(exportRequests.at(-1).accept, "text/html")
    state = await dialogState()
    assert.deepEqual([state.phase, state.submitDisabled, state.closeDisabled], ["idle", false, false], JSON.stringify(state))

    // Preparation is counted in seconds without a bar and cannot be cancelled.
    // The file is prepared first; saving needs its own gesture so a long fetch
    // cannot consume transient activation before a[download] is clicked.
    await cdp.evaluate(`(() => {
      const created = []
      const revoked = []
      const clicks = []
      const createObjectUrl = URL.createObjectURL.bind(URL)
      const revokeObjectUrl = URL.revokeObjectURL.bind(URL)
      const anchorClick = HTMLAnchorElement.prototype.click
      globalThis.__exportObjectUrls = { created, revoked, clicks }
      URL.createObjectURL = (blob) => { const url = createObjectUrl(blob); created.push({ size: blob.size, type: blob.type, url }); return url }
      URL.revokeObjectURL = (url) => { revoked.push(url); return revokeObjectUrl(url) }
      HTMLAnchorElement.prototype.click = function () {
        if (this.download) clicks.push({ name: this.download, href: this.href })
        return anchorClick.call(this)
      }
      localStorage.removeItem("kronika.export-seconds")
    })()`)
    exportPlans.push("stream")
    await clickCenter(cdp, '[data-testid="export-submit"]')
    await cdp.waitFor(`document.querySelector('[data-testid="export-dialog"]').dataset.phase === "preparing"`, "Export preparation")
    await delay(2_600)
    state = await dialogState()
    assert.match(state.status, /^preparing the slice · [2-9] s$/, JSON.stringify(state))
    assert.equal(state.closeDisabled, true, JSON.stringify(state))
    assert.equal(await cdp.evaluate(`document.querySelector('[data-testid="logout-action"]').disabled`), true)
    assert.equal(await cdp.evaluate(`document.querySelector('[data-testid="export-dialog"]').getAttribute("aria-busy")`), "true")
    await pressEscape()
    await delay(200)
    assert.equal(await cdp.evaluate(`document.querySelector('[data-testid="export-dialog"]')?.dataset.phase`), "preparing", "Escape does not abandon a running export")
    const held = heldExports.shift()
    assert.notEqual(held, undefined)
    held.writeHead(200, {
      "Cache-Control": "no-store",
      "Content-Disposition": `attachment; filename="${exportFilename}"`,
      "Content-Length": Buffer.byteLength(exportHtml),
      "Content-Type": "text/html; charset=utf-8",
    })
    held.flushHeaders()
    held.write(exportChunks[0])
    await cdp.waitFor(`document.querySelector('[data-testid="export-dialog"]').dataset.phase === "downloading"`, "Export response headers")
    state = await dialogState()
    assert.match(state.status, /^downloading · [\d.,]+ (B|KiB) \/ 12[.,]\d KiB$/, JSON.stringify(state))
    for (const chunk of exportChunks.slice(1, -1)) held.write(chunk)
    held.end(exportChunks.at(-1))
    await cdp.waitFor(`document.querySelector('[data-testid="export-dialog"]').dataset.phase === "ready"`, "the prepared export", 15_000)
    state = await dialogState()
    const namePattern = exportFilename.replace(/\./g, "\\.")
    assert.match(state.status, new RegExp(`^ready: ${namePattern} · 12[.,]\\d KiB · \\d+ s · choose Download to save it$`), JSON.stringify(state))
    assert.equal(state.closeDisabled, false)
    const exportUrls = () => cdp.evaluate(`JSON.stringify(globalThis.__exportObjectUrls)`)
    let urls = await exportUrls()
    let parsed = JSON.parse(urls)
    assert.equal(parsed.created.length, 0, urls)
    assert.deepEqual(parsed.revoked, [], urls)
    assert.deepEqual(parsed.clicks, [], urls)
    assert.ok(Number(await cdp.evaluate(`localStorage.getItem("kronika.export-seconds")`)) > 0)

    // One gesture = one handoff = one object URL. It stays alive while the
    // browser performs the asynchronous save and is released when the state ends.
    await clickCenter(cdp, '[data-testid="export-download"]')
    await cdp.waitFor(`document.querySelector('[data-testid="export-dialog"]').dataset.phase === "handed"`, "the handed-off export")
    state = await dialogState()
    assert.match(state.status, new RegExp(`^handed to the browser: ${namePattern} · 12[.,]\\d KiB · check Downloads or Files; use Download again if nothing was saved$`), JSON.stringify(state))
    urls = await exportUrls()
    parsed = JSON.parse(urls)
    assert.equal(parsed.created.length, 1, urls)
    assert.equal(parsed.created[0].size, Buffer.byteLength(exportHtml), urls)
    assert.deepEqual(parsed.revoked, [], urls, "no synchronous revoke after click")
    assert.equal(parsed.clicks.length, 1, urls)
    assert.equal(parsed.clicks[0].name, exportFilename)
    assert.match(parsed.clicks[0].href, /^blob:/)

    // A retry reuses the same URL: a cancelled share sheet needs no new allocation.
    await clickCenter(cdp, '[data-testid="export-download"]')
    await cdp.waitFor(`globalThis.__exportObjectUrls.clicks.length === 2`, "the retried handoff")
    urls = await exportUrls()
    parsed = JSON.parse(urls)
    assert.equal(parsed.created.length, 1, urls)
    assert.deepEqual(parsed.revoked, [], urls)
    assert.equal(parsed.clicks.length, 2, urls)
    await clickCenter(cdp, '[data-testid="export-again"]')
    await cdp.waitFor(`document.querySelector('[data-testid="export-dialog"]').dataset.phase === "idle" && document.querySelector('[data-testid="export-submit"]') !== null`, "another export offered")
    urls = await exportUrls()
    parsed = JSON.parse(urls)
    assert.deepEqual(parsed.revoked, [parsed.created[0].url], urls)

    // The second run remembers how long the first one took.
    exportPlans.push("stream")
    await clickCenter(cdp, '[data-testid="export-submit"]')
    await cdp.waitFor(`document.querySelector('[data-testid="export-dialog"]').dataset.phase === "preparing"`, "the second preparation")
    await delay(400)
    assert.match((await dialogState()).status, /^preparing the slice · \d+ s · last time \d+ s$/)
    const second = heldExports.shift()
    second.writeHead(200, { "Cache-Control": "no-store", "Content-Disposition": `attachment; filename="${exportFilename}"`, "Content-Type": "text/html; charset=utf-8" })
    second.end(exportHtml)
    await cdp.waitFor(`document.querySelector('[data-testid="export-dialog"]').dataset.phase === "ready"`, "the second prepared export", 15_000)
    urls = await exportUrls()
    parsed = JSON.parse(urls)
    assert.equal(parsed.created.length, 1, urls, "an unconsumed prepared report allocates no object URL")
    assert.equal(parsed.revoked.length, 1, urls)
    assert.equal(parsed.clicks.length, 2, urls)
    await clickCenter(cdp, '[data-testid="export-again"]')
    await cdp.waitFor(`document.querySelector('[data-testid="export-submit"]') !== null && !document.querySelector('[data-testid="export-submit"]').disabled`, "a third export offered")
    urls = await exportUrls()
    parsed = JSON.parse(urls)
    assert.equal(parsed.created.length, 1, urls)
    assert.equal(parsed.revoked.length, 1, urls)

    // A connection lost before any status leaves the server state unknown: no restart, no close.
    dropExports = true
    await clickCenter(cdp, '[data-testid="export-submit"]')
    await cdp.waitFor(`document.querySelector('[data-testid="export-dialog"]').dataset.phase === "unknown"`, "unknown server state after a pre-header disconnect", 10_000)
    state = await dialogState()
    assert.equal(state.status, "Connection lost. The server may still be preparing the report; a new run stays locked", JSON.stringify(state))
    assert.deepEqual([state.closeDisabled, state.submitDisabled], [true, true], JSON.stringify(state))
    urls = await exportUrls()
    parsed = JSON.parse(urls)
    assert.equal(parsed.created.length, 1, urls, "a lost connection leaves no object URL behind")
    assert.equal(parsed.revoked.length, 1, urls)
    await pressEscape()
    await delay(200)
    assert.equal(await cdp.evaluate(`document.querySelector('[data-testid="export-dialog"]')?.dataset.phase`), "unknown")
    dropExports = false
    await cdp.send("Page.reload")
    await cdp.waitFor(`document.querySelector('[data-testid="export-trigger"]:not(:disabled)') !== null && document.querySelector('[data-testid="export-dialog"]') === null`, "the reloaded page", 15_000)
    await cdp.waitFor(`document.querySelector('[data-testid="hour-timeline"] .u-over') !== null`, "the reloaded timeline", 15_000)

    await openDialog()
    await closeIdleDialog()
    const idleBaseUrl = await cdp.evaluate("location.href")
    await cdp.evaluate(`(() => { const next = new URL(location.href); next.searchParams.set("export_probe", "idle"); history.pushState({}, "", next) })()`)
    await openDialog()
    await cdp.evaluate("history.back()")
    await cdp.waitFor(`document.querySelector('[data-testid="export-dialog"]') === null`, "idle Back close")
    await cdp.waitFor(`location.href === ${JSON.stringify(idleBaseUrl)}`, "idle Back address")
    await openDialog()
    await cdp.evaluate(`document.querySelector('[data-testid="hour-next"]').click()`)
    await cdp.waitFor(`document.querySelector('[data-testid="export-dialog"]') === null`, "idle hour close")
    await cdp.waitFor(`Math.floor(Number(new URL(location.href).searchParams.get("at")) / ${HOUR_US}) * ${HOUR_US} === ${HOUR + HOUR_US}`, "the next selected hour", 15_000)
    await cdp.evaluate("history.back()")
    await cdp.waitFor(`Math.floor(Number(new URL(location.href).searchParams.get("at")) / ${HOUR_US}) * ${HOUR_US} === ${HOUR}`, "the restored selected hour", 15_000)

    for (const width of [1280, 800, 360]) {
      await setViewport(width)
      for (const locale of ["ru", "en"]) {
        await setLocale(locale)
        await openDialog()
        const measured = await cdp.evaluate(`(() => {
          const node = document.querySelector('[data-testid="export-dialog"]')
          const rect = node.getBoundingClientRect()
          const targets = [...node.querySelectorAll("button, input")].filter((candidate) => candidate.offsetParent !== null).map((candidate) => { const box = candidate.getBoundingClientRect(); return { id: candidate.dataset.testid ?? candidate.textContent, height: box.height, width: box.width } })
          return {
            bottom: rect.bottom, top: rect.top, left: rect.left, right: rect.right, viewport: { height: innerHeight, width: innerWidth },
            overflow: document.documentElement.scrollWidth > document.documentElement.clientWidth,
            presets: [...node.querySelectorAll('[data-testid^="export-preset-"]')].map((candidate) => candidate.textContent),
            targets,
            title: node.querySelector("h2").textContent,
          }
        })()`)
        const label = `${width}px ${locale}: ${JSON.stringify(measured)}`
        assert.equal(measured.overflow, false, label)
        assert.ok(measured.left >= -1 && measured.right <= measured.viewport.width + 1 && measured.top >= -1 && measured.bottom <= measured.viewport.height + 1, label)
        assert.equal(measured.title, locale === "ru" ? "Экспорт HTML" : "HTML export", label)
        assert.deepEqual(measured.presets, locale === "ru" ? ["Этот час", "±5 мин", "±15 мин", "±30 мин"] : ["This hour", "±5 min", "±15 min", "±30 min"], label)
        if (width === 360) {
          assert.ok(Math.abs(measured.bottom - measured.viewport.height) <= 1 && measured.right - measured.left >= measured.viewport.width - 1, `the phone sheet: ${label}`)
          assert.ok(measured.targets.every(({ height }) => height >= 43.5), label)
        } else {
          assert.ok(Math.abs(measured.left - (measured.viewport.width - measured.right)) <= 2 && measured.right - measured.left <= 600, `centred: ${label}`)
        }
        await closeIdleDialog()
      }
    }
    assert.deepEqual(page.external, [])
  } finally {
    for (const response of heldExports) response.destroy()
    socket?.close()
    await stopBrowser(browser)
    await new Promise((resolve) => server.close(resolve))
    await removeBrowserProfile(profile)
  }
})
