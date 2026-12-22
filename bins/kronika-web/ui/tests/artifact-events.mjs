import assert from "node:assert/strict"
import { mkdtemp, readFile } from "node:fs/promises"
import { createServer } from "node:http"
import { tmpdir } from "node:os"
import { join } from "node:path"
import test from "node:test"
import { gunzipSync } from "node:zlib"
import {
  answerSession,
  ARTIFACT,
  AT,
  browserDebugPort,
  browserIsAuthenticated,
  cdpSession,
  delay,
  enablePage,
  EVENT_SCOPE_AFTER,
  EVENT_SCOPE_AT,
  launchBrowser,
  ndjson,
  pageSocket,
  removeBrowserProfile,
  requestRecord,
  SEGMENT,
  SESSION_COOKIE,
  SLOW_DETAIL_REF,
  SLOW_PATTERN,
  SLOW_STORED_TEXT,
  stopBrowser,
  submitLogin,
  trackPage,
  unauthorized,
  waitForRequests,
} from "./artifact-browser.mjs"
import { expansionGeometryExpression, settleLayout } from "./artifact-geometry.mjs"
import { answerHeatmap, answerSnapshotNeighbor } from "./artifact-records.mjs"
import { slowQueryDetailRecords, slowQueryEventRecords, slowQueryTimelineRecords } from "./artifact-system-records.mjs"

test("the first Events table settles before timeline lanes start", { timeout: 60_000 }, async () => {
  const html = gunzipSync(await readFile(ARTIFACT))
  const requests = []
  const authState = { valid: true }
  const held = { events: null, lanes: null }
  let eventsRequested
  let lanesRequested
  const eventsRequest = new Promise((resolve) => { eventsRequested = resolve })
  const lanesRequest = new Promise((resolve) => { lanesRequested = resolve })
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
    if (url.pathname === "/api/events") {
      held.events = response
      eventsRequested()
      return
    }
    if (url.pathname === "/api/hour") {
      if (url.searchParams.get("part") === "base") return ndjson(response, slowQueryTimelineRecords())
      if (url.searchParams.get("part") === "lanes") {
        held.lanes = response
        lanesRequested()
        return
      }
    }
    response.writeHead(404)
    response.end()
  })
  await new Promise((resolve, reject) => {
    server.once("error", reject)
    server.listen(0, "127.0.0.1", resolve)
  })
  const address = server.address()
  if (address === null || typeof address === "string") throw new Error("focused browser server has no TCP address")
  const origin = `http://127.0.0.1:${address.port}`
  const profile = await mkdtemp(join(tmpdir(), "b-"))
  const browser = launchBrowser(profile)
  const page = { errors: [], external: [], responses: [] }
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
    await cdp.send("Page.navigate", { url: `${origin}/?at=${AT}&view=events` })

    await eventsRequest
    await delay(100)
    assert.equal(requests.some(({ path, query }) => path === "/api/hour" && new URLSearchParams(query).get("part") === "lanes"), false)
    assert.equal(await cdp.evaluate(`document.querySelector('[data-testid="events-console"]') !== null`), true)
    assert.equal(await cdp.evaluate(`document.querySelector('[data-testid="events-console"] > header [role="status"]')?.textContent`), "Loading log…")
    assert.equal(await cdp.evaluate(`document.querySelector('[data-testid="events-console"] > header').textContent.includes("0")`), false)
    assert.equal(await cdp.evaluate(`new URL(location.href).searchParams.get("at")`), String(AT))

    ndjson(held.events, slowQueryEventRecords())
    held.events = null
    await cdp.waitFor(`document.querySelector('[data-testid="event-entry-title"]') !== null`, "the first Events table", 15_000)
    await lanesRequest
    // A flat series collapses the chart tile by design; the row never exceeds the full tile height.
    // The tiles row is as tall as the --h-top-row token (a formula of the viewport); a flat series collapses it.
    // Narrow viewports stack the state and chart tiles (S12); wide ones keep the 196 px row.
    assert.ok(await cdp.evaluate(`(() => { const height = document.querySelector('[data-testid="timeline-empty"], .timeline-preview').getBoundingClientRect().height; return height >= 60 && height <= 420 })()`))

    ndjson(held.lanes, [{ record: "error", error: "stale" }])
    held.lanes = null
    await delay(100)
    assert.equal(await cdp.evaluate(`document.querySelector('[data-testid="event-entry-title"]') !== null`), true)
    assert.equal(await cdp.evaluate(`new URL(location.href).searchParams.get("at")`), String(AT))
    assert.deepEqual(page.errors, [])
    assert.deepEqual(page.external, [])
  } finally {
    for (const response of Object.values(held)) response?.destroy()
    socket?.close()
    await stopBrowser(browser)
    await new Promise((resolve) => server.close(resolve))
    await removeBrowserProfile(profile)
  }
})

test("the slow-query group loads one opaque representative detail and preserves incomplete results", { timeout: 60_000 }, async () => {
  const html = gunzipSync(await readFile(ARTIFACT))
  const authState = { valid: false }
  const requests = []
  let heldDetail = null
  const server = createServer((request, response) => {
    const url = new URL(request.url ?? "/", "http://127.0.0.1")
    requests.push(requestRecord(request, url))
    if (url.pathname === "/") {
      response.writeHead(200, { "Content-Type": "text/html; charset=utf-8" })
      response.end(html)
      return
    }
    if (url.pathname === "/auth/session") {
      answerSession(request, response, authState)
      return
    }
    if (url.pathname.startsWith("/api/") && !browserIsAuthenticated(request, authState)) {
      unauthorized(response)
      return
    }
    if (url.pathname === "/api/instance-label") {
      response.writeHead(200, { "Content-Type": "application/json" })
      response.end(JSON.stringify({ record: "instance_label", database: null }))
      return
    }
    if (url.pathname === "/api/snapshot/neighbor") return answerSnapshotNeighbor(url, response)
    if (url.pathname === "/api/heatmap") return answerHeatmap(url, response)
    if (url.pathname === "/api/catalog") {
      ndjson(response, [])
      return
    }
    if (url.pathname === "/api/events") {
      ndjson(response, slowQueryEventRecords(Number(url.searchParams.get("from"))))
      return
    }
    if (url.pathname === "/api/row-detail") {
      heldDetail = response
      return
    }
    if (url.pathname === "/api/hour") {
      if (url.searchParams.has("section")) {
        ndjson(response, [{ record: "series_segment", segment: { id: SEGMENT } }])
        return
      }
      ndjson(response, slowQueryTimelineRecords())
      return
    }
    response.writeHead(404)
    response.end()
  })
  await new Promise((resolve, reject) => {
    server.once("error", reject)
    server.listen(0, "127.0.0.1", resolve)
  })
  const address = server.address()
  if (address === null || typeof address === "string") throw new Error("artifact test server has no TCP address")
  const origin = `http://127.0.0.1:${address.port}`
  const profile = await mkdtemp(join(tmpdir(), "b-"))
  const browser = launchBrowser(profile)
  let socket
  try {
    const debugPort = await browserDebugPort(profile, browser)
    socket = await pageSocket(debugPort)
    const cdp = cdpSession(socket)
    const page = { errors: [], external: [], responses: [] }
    trackPage(socket, origin, page)
    await enablePage(cdp)
    await cdp.send("Emulation.setDeviceMetricsOverride", { deviceScaleFactor: 1, height: 882, mobile: false, width: 1280 })
    const initialAt = EVENT_SCOPE_AT
    const matchingFind = "source:pg_log_slow_queries"
    await cdp.send("Page.navigate", { url: `${origin}/?at=${initialAt}&view=events&find=${encodeURIComponent(matchingFind)}` })
    await cdp.waitFor(`document.querySelector('[data-testid="login-card"]') !== null`, "login form")
    await submitLogin(cdp)
    await cdp.waitFor(`document.querySelector('[data-testid="event-entry-title"]') !== null`, "the slow-query entry")
    await cdp.waitFor(`document.querySelector('[data-marker-count="4"]') !== null`, "the mixed timeline marker")
    await cdp.waitFor(`document.querySelector('[data-testid="events-truncated"]') !== null`, "the incomplete Events notice")
    await waitForRequests(() => requests.filter(({ path }) => path.startsWith("/api/")).length >= 4)
    await delay(200)

    const initialApi = requests.filter(({ path }) => path.startsWith("/api/"))
    assert.equal(initialApi.length, 4, JSON.stringify(initialApi, null, 2))
    assert.equal(initialApi.filter(({ path }) => path === "/api/events").length, 1)
    assert.equal(initialApi.filter(({ path }) => path === "/api/row-detail").length, 0)
    assert.equal(await cdp.evaluate(`document.querySelector('[data-testid="events-console"]').textContent.includes(${JSON.stringify(SLOW_STORED_TEXT)})`), false)
    assert.deepEqual(await cdp.evaluate(`(() => {
      const url = new URL(location.href)
      return { at: url.searchParams.get("at"), find: url.searchParams.get("find"), view: url.searchParams.get("view") }
    })()`), { at: String(initialAt), find: matchingFind, view: "events" })
    assert.match(await cdp.evaluate(`document.querySelector('[data-testid="events-truncated"]').textContent`), /result is incomplete/)

    const pressEnter = async () => {
      await cdp.send("Input.dispatchKeyEvent", { type: "keyDown", key: "Enter", code: "Enter", nativeVirtualKeyCode: 13, text: "\r", unmodifiedText: "\r", windowsVirtualKeyCode: 13 })
      await cdp.send("Input.dispatchKeyEvent", { type: "keyUp", key: "Enter", code: "Enter", nativeVirtualKeyCode: 13, windowsVirtualKeyCode: 13 })
    }
    await cdp.evaluate(`document.querySelector('[data-testid="event-entry"] > button').focus()`)
    await pressEnter()
    await cdp.waitFor(`document.querySelector('[data-testid="event-entry-facts"]') !== null`, "the keyboard-expanded slow-query group")
    assert.equal(requests.filter(({ path }) => path === "/api/row-detail").length, 0)

    await cdp.evaluate(`document.querySelector('[data-testid="locale-ru"]').click()`)
    await settleLayout(cdp)
    const title = await cdp.evaluate(`document.querySelector('[data-testid="event-entry-title"]').textContent`)
    assert.equal(title, SLOW_PATTERN)
    const entryText = await cdp.evaluate(`document.querySelector('[data-testid="event-entry"]').textContent`)
    assert.match(entryText, /3 раз/)
    assert.match(entryText, /6,29 с/)
    assert.match(entryText, /12,6 с/)
    assert.match(await cdp.evaluate(`document.querySelector('[data-testid="events-truncated"]').textContent`), /результат неполный/)
    await settleLayout(cdp)

    const landscape = await cdp.evaluate(expansionGeometryExpression())
    assert.equal(landscape.innerWidth, 1280)
    assert.ok(landscape.scrollWidth <= landscape.clientWidth, JSON.stringify(landscape))
    assert.deepEqual(landscape.chips.map(({ text }) => text), ["3", "6,29 с", "12,6 с"])
    // A fact is unreadable when its value drifts to the far edge of a
    // full-width surface, which is what the dock's two-track row used to do.
    assert.ok(landscape.chips.every(({ gap }) => gap >= 0 && gap <= 12), JSON.stringify(landscape.chips))
    assert.equal(landscape.chips.every(({ sameRow }) => sameRow), true, JSON.stringify(landscape.chips))
    assert.ok(landscape.chips.every(({ height }) => height <= 28), JSON.stringify(landscape.chips))
    assert.equal(landscape.rawRows, 0)
    assert.doesNotMatch(landscape.text, /тыс\.\s*мс/iu)
    assert.equal(await cdp.evaluate(`document.querySelector('[data-testid="inspector"][data-dock="bottom"] [data-testid="event-entry-detail"]') !== null`), true)

    await cdp.evaluate(`(() => {
      const button = document.querySelector('[data-testid="event-representative-detail"]')
      window.__eventRepresentativeButton = button
      button.focus()
    })()`)
    await pressEnter()
    await waitForRequests(() => requests.some(({ path }) => path === "/api/row-detail"))
    await cdp.waitFor(`document.querySelector('[data-testid="event-representative-detail"]')?.dataset.detailStatus === "loading"`, "the held representative detail")
    const detailRequests = requests.filter(({ path }) => path === "/api/row-detail")
    assert.equal(detailRequests.length, 1)
    assert.equal(detailRequests[0]?.method, "GET")
    const detailQuery = new URLSearchParams(detailRequests[0]?.query)
    assert.deepEqual([...detailQuery.keys()], ["detail_ref"])
    assert.equal(detailQuery.get("detail_ref"), SLOW_DETAIL_REF)
    assert.deepEqual(await cdp.evaluate(`(() => {
      const button = document.querySelector('[data-testid="event-representative-detail"]')
      const url = new URL(location.href)
      return {
        ariaDisabled: button.getAttribute("aria-disabled"),
        at: url.searchParams.get("at"),
        busy: button.getAttribute("aria-busy"),
        disabled: button.disabled,
        focused: document.activeElement === button,
        sameButton: window.__eventRepresentativeButton === button,
        status: button.dataset.detailStatus,
      }
    })()`), { ariaDisabled: "true", at: String(initialAt), busy: "true", disabled: false, focused: true, sameButton: true, status: "loading" })

    ndjson(heldDetail, slowQueryDetailRecords())
    heldDetail = null
    await cdp.waitFor(`document.querySelector('[data-testid="event-representative-detail"]')?.dataset.detailStatus === "loaded"`, "the representative detail")
    assert.deepEqual(await cdp.evaluate(`(() => {
      const button = document.querySelector('[data-testid="event-representative-detail"]')
      const occurrence = document.querySelector('[data-testid="event-representative-occurrence"]')
      const url = new URL(location.href)
      return {
        at: url.searchParams.get("at"),
        focused: document.activeElement === button,
        sameButton: window.__eventRepresentativeButton === button,
        storedText: occurrence.querySelector("pre").textContent,
      }
    })()`), { at: String(initialAt), focused: true, sameButton: true, storedText: SLOW_STORED_TEXT })

    await cdp.evaluate(`document.querySelector('[data-testid="event-entry"] > button').focus()`)
    await pressEnter()
    await cdp.waitFor(`document.querySelector('[data-testid="event-entry-detail"]') === null`, "the collapsed slow-query group")
    await pressEnter()
    await cdp.waitFor(`document.querySelector('[data-testid="event-representative-detail"]')?.dataset.detailStatus === "loaded"`, "the cached representative detail")
    await cdp.evaluate(`document.querySelector('[data-testid="locale-en"]').click()`)
    await cdp.waitFor(`document.querySelector('[data-testid="event-representative-detail"]')?.textContent.includes("Go to recorded time") === true`, "the English cached detail")
    assert.equal(requests.filter(({ path }) => path === "/api/row-detail").length, 1)
    await cdp.evaluate(`document.querySelector('[data-testid="locale-ru"]').click()`)

    await cdp.evaluate(`document.querySelector('[data-testid="event-representative-detail"]').focus()`)
    await pressEnter()
    await cdp.waitFor(`new URL(location.href).searchParams.get("at") === ${JSON.stringify(String(AT))}`, "the exact representative timestamp")
    assert.deepEqual(await cdp.evaluate(`(() => {
      const url = new URL(location.href)
      return { at: url.searchParams.get("at"), find: url.searchParams.get("find"), view: url.searchParams.get("view") }
    })()`), { at: String(AT), find: matchingFind, view: "events" })
    assert.equal(requests.filter(({ path }) => path === "/api/row-detail").length, 1)

    assert.deepEqual(await cdp.evaluate(`(() => {
      const marker = document.querySelector('[data-marker-count="4"]')
      return {
        composition: marker.dataset.markerComposition,
        locators: marker.dataset.markerLocatorCount,
        text: marker.textContent,
      }
    })()`), { composition: "event:2 known_bad:2", locators: "5", text: "22" })
    await cdp.evaluate(`document.querySelector('[data-marker-count="4"]').click()`)
    await cdp.waitFor(`document.querySelector('[data-testid="event-entry-title"]') !== null`, "the non-representative event scope")
    await cdp.waitFor(`document.querySelector('[data-testid="events-scope"]')?.dataset.eventMarks === "2"`, "the explicit timeline selection")
    await waitForRequests(() => requests.filter(({ path }) => path === "/api/events").length === 2)
    const selectedScope = await cdp.evaluate(`(() => {
      const scope = document.querySelector('[data-testid="events-scope"]')
      const marks = document.querySelector('[data-testid="event-marks"]')
      return {
        log: scope.dataset.eventMarks,
        sharp: scope.dataset.sharpRiseMarks,
        text: scope.textContent,
        threshold: scope.dataset.thresholdMarks,
        thresholdText: marks.textContent,
      }
    })()`)
    assert.equal(selectedScope.log, "2")
    assert.equal(selectedScope.sharp, "0")
    // The slow log row is counted once in the journal and also carries a threshold signal.
    assert.equal(selectedScope.threshold, "3")
    assert.match(selectedScope.text, /Выбрано на шкале.*События журнала: 2.*Срабатывания порогов: 3.*Весь час/s)
    assert.match(selectedScope.thresholdText, /Показатели: 3 · Срабатывания: 3/)
    assert.equal((selectedScope.thresholdText.match(/×1/g) ?? []).length, 3)
    assert.equal(await cdp.evaluate(`document.querySelectorAll('.inspector [data-testid="marked-rows"] button').length`), 5)
    const scopedRequest = requests.filter(({ path }) => path === "/api/events").at(-1)
    const scopedQuery = new URLSearchParams(scopedRequest.query)
    assert.equal(scopedQuery.get("from"), String(EVENT_SCOPE_AT))
    assert.equal(scopedQuery.get("to"), String(EVENT_SCOPE_AFTER + 1))
    assert.deepEqual(scopedQuery.getAll("source"), ["pg_log_slow_queries"])

    await cdp.send("Emulation.setDeviceMetricsOverride", { deviceScaleFactor: 1, height: 882, mobile: false, width: 480 })
    await settleLayout(cdp)
    const narrow = await cdp.evaluate(expansionGeometryExpression())
    assert.equal(narrow.innerWidth, 480)
    assert.ok(narrow.scrollWidth <= narrow.clientWidth, JSON.stringify(narrow))
    assert.equal(narrow.chips.every(({ gap, sameRow }) => sameRow && gap >= 0 && gap <= 12), true, JSON.stringify(narrow.chips))

    await cdp.send("Emulation.setDeviceMetricsOverride", { deviceScaleFactor: 1, height: 882, mobile: false, width: 1280 })
    await cdp.evaluate(`document.querySelector('[data-testid="events-scope"] button:last-child').click()`)
    await cdp.waitFor(`document.querySelector('[data-testid="events-scope"]') === null`, "the whole-hour Events scope")
    await waitForRequests(() => requests.filter(({ path }) => path === "/api/events").length === 3)
    await cdp.evaluate(`(() => {
      const input = document.querySelector('[data-testid="events-console"] input[type="search"]')
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value").set.call(input, "text:never-present")
      input.dispatchEvent(new Event("input", { bubbles: true }))
      input.form.requestSubmit()
    })()`)
    await cdp.waitFor(`new URL(location.href).searchParams.get("find") === "text:never-present" && document.querySelector('[data-testid="event-entry"]') === null`, "the filtered incomplete Events result")
    assert.match(await cdp.evaluate(`document.querySelector('[data-testid="events-truncated"]').textContent`), /результат неполный/)
    await cdp.evaluate(`document.querySelector('[data-testid="locale-en"]').click()`)
    assert.match(await cdp.evaluate(`document.querySelector('[data-testid="events-truncated"]').textContent`), /result is incomplete/)
    assert.equal(requests.filter(({ path }) => path === "/api/events").length, 3)
    assert.equal(requests.filter(({ path, query }) => path === "/api/hour" && new URLSearchParams(query).has("section")).length, 0)
    assert.equal(requests.filter(({ path }) => path === "/api/row-detail").length, 1)
    assert.deepEqual(page.errors, [])
    assert.deepEqual(page.external, [])
  } finally {
    heldDetail?.destroy()
    socket?.close()
    await stopBrowser(browser)
    await new Promise((resolve) => server.close(resolve))
    await removeBrowserProfile(profile)
  }
})
