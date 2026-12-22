import assert from "node:assert/strict"
import { mkdtemp, readFile } from "node:fs/promises"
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
  cdpSession,
  enablePage,
  HOUR,
  HOUR_US,
  launchBrowser,
  ndjson,
  pageSocket,
  removeBrowserProfile,
  SEGMENT,
  SESSION_COOKIE,
  stopBrowser,
  trackPage,
  waitForRequests,
} from "./artifact-browser.mjs"
import { settleLayout } from "./artifact-geometry.mjs"
import { snapshotRecords, statementRecords, timelineRecords } from "./artifact-records.mjs"
import { processSummaryRecords } from "./artifact-system-records.mjs"

test("shared timeline and SQL dock stay in place across views", { timeout: 60_000 }, async () => {
  const html = gunzipSync(await readFile(ARTIFACT))
  const records = timelineRecords()
  records.push({ record: "lane", segment_id: SEGMENT, lane: "cpu_busy", ts: AT, value: 81 })
  const spike = records.find(({ record }) => record === "finding")
  for (const [i, offset] of [-2, -1, 1, 2].entries()) {
    records.push({ ...spike, row_ordinal: String(200 + i), ts: String(AT + offset) })
  }
  const server = createServer((request, response) => {
    const url = new URL(request.url ?? "/", "http://127.0.0.1")
    if (url.pathname === "/") { response.writeHead(200, { "Content-Type": "text/html" }); response.end(html); return }
    if (url.pathname === "/auth/session") { response.writeHead(204); response.end(); return }
    if (url.pathname === "/api/instance-label") return answerInstanceLabel(response)
    if (url.pathname === "/api/hour") return ndjson(response, records)
    if (url.pathname.endsWith("/snapshot")) return ndjson(response,
      url.searchParams.getAll("section").includes("pg_stat_statements") ? statementRecords(true) : snapshotRecords())
    ndjson(response, [])
  })
  await new Promise((resolve, reject) => { server.once("error", reject); server.listen(0, "127.0.0.1", resolve) })
  const origin = `http://127.0.0.1:${server.address().port}`
  const profile = await mkdtemp(join(tmpdir(), "b-"))
  const browser = launchBrowser(profile)
  const page = { errors: [], external: [], responses: [] }
  let socket
  try {
    socket = await pageSocket(await browserDebugPort(profile, browser))
    const cdp = cdpSession(socket)
    trackPage(socket, origin, page)
    await enablePage(cdp)
    await cdp.send("Emulation.setDeviceMetricsOverride", { deviceScaleFactor: 1, height: 960, mobile: false, width: 1536 })
    await cdp.send("Page.navigate", { url: `${origin}/?at=${AT}&view=pg.activity` })
    const openRow = async (section) => {
      const row = `document.querySelector('[data-testid="pg-${section}-table"] .entity-row')`
      await cdp.waitFor(`${row} !== null`, section + " row")
      await cdp.evaluate(`${row}.click()`)
      await cdp.waitFor(`document.querySelector('.inspector .session-grid [data-testid="pg-exact-query"]') !== null`, section + " SQL")
      await settleLayout(cdp)
      return cdp.evaluate(`(() => {
        const panel = document.querySelector(".inspector")
        const { x, y, width, height } = panel.getBoundingClientRect()
        return [panel.dataset.dock, x, y, width, height]
      })()`)
    }
    const activity = await openRow("activity")
    assert.equal(activity[0], "bottom")
    const header = `(() => {
      const el = document.querySelector(".workspace > .timeline-shell")
      const { x, y, width, height } = el.getBoundingClientRect()
      return [el.dataset.lane, x, y, width, height]
    })()`
    const before = await cdp.evaluate(header)
    assert.equal(before[4], 196)
    await cdp.evaluate(`document.querySelector('[data-testid="compare-series"]').click()`)
    await cdp.waitFor(`document.querySelectorAll(".comparison .u-over").length === 3`, "three real series")
    await settleLayout(cdp)
    assert.equal(await cdp.evaluate(`new Set([...document.querySelectorAll(".comparison .u-over")].map(el => {
      const {x, width} = el.getBoundingClientRect()
      return x + ":" + width
    })).size`), 1)
    await cdp.evaluate(`document.querySelector(".comparison header button:last-child").click()`)
    const counts = () => cdp.evaluate(`[...document.querySelectorAll('.workspace > .timeline-shell [data-marker-count]')].map(b => Number(b.dataset.markerCount))`)
    assert.deepEqual(await counts(), [2, 3], "separate events a microsecond apart across the half-hour")
    await cdp.evaluate(`[...document.querySelectorAll(".section-bar__tabs button")].find(b => b.textContent === "Statements").click()`)
    assert.deepEqual(await openRow("statements"), activity)
    assert.deepEqual(await cdp.evaluate(header), before)
    await cdp.evaluate(`document.querySelector('[data-testid="inspector-dock"]').click()`)
    await cdp.waitFor(`document.querySelector('[data-dock="right"] .session-grid') !== null`, "right dock")
    await cdp.evaluate(`[...document.querySelectorAll(".section-bar__tabs button")].find(b => b.textContent === "Activity").click()`)
    assert.equal((await openRow("activity"))[0], "right")
    assert.deepEqual(await counts(), [2, 3], "docking must not regroup events")
    assert.deepEqual(await cdp.evaluate(header), before, "right dock starts below the full-width timeline")
    await cdp.evaluate(`document.querySelector('[data-testid="inspector-tab-fields"]').click()`)
    await cdp.waitFor(`document.querySelector('.record-fields [data-field="pid"]') !== null`, "selected row fields")
    assert.deepEqual(page.errors, [])
  } finally {
    socket?.close()
    await stopBrowser(browser)
    server.closeAllConnections()
    await new Promise((resolve) => server.close(resolve))
    await removeBrowserProfile(profile)
  }
})

test("hour refresh updates open Activity ledgers without moving an explicit cursor", { timeout: 60_000 }, async () => {
  const html = gunzipSync(await readFile(ARTIFACT))
  const heatmaps = []
  let holdNext = false
  let held = null
  const server = createServer((request, response) => {
    const url = new URL(request.url ?? "/", "http://127.0.0.1")
    if (url.pathname === "/") { response.writeHead(200, { "Content-Type": "text/html" }); response.end(html); return }
    if (url.pathname === "/auth/session") { response.writeHead(204); response.end(); return }
    if (url.pathname === "/api/instance-label") return answerInstanceLabel(response)
    if (url.pathname === "/api/hour") {
      if (url.searchParams.get("section") === "os_process_summary") return ndjson(response, processSummaryRecords(HOUR, 3, 80))
      return ndjson(response, timelineRecords())
    }
    if (url.pathname.endsWith("/snapshot")) return ndjson(response,
      url.searchParams.getAll("section").includes("pg_stat_statements") ? statementRecords(true) : snapshotRecords())
    if (url.pathname === "/api/heatmap") {
      heatmaps.push(url)
      const count = heatmaps.length
      const columns = Number(url.searchParams.get("columns"))
      assert.equal(url.searchParams.get("from"), String(HOUR))
      assert.equal(url.searchParams.get("to"), String(HOUR + HOUR_US - 1))
      const cells = Array.from({ length: columns }, (_, index) => index < count ? count * 100 : null)
      const records = [
        { record: "heatmap", class: "cumulative", summary: "sum", entity_count: 1, others_count: 0,
          labels: [], intervals: Array.from({ length: columns }, (_, index) => ({
            start: String(HOUR + index * HOUR_US / columns), end: String(HOUR + (index + 1) * HOUR_US / columns - 1),
          })) },
        { record: "heatmap_row", type_id: url.searchParams.get("section") === "os_process" ? "1100001" : "1002003", identity: url.searchParams.get("section") === "os_process" ? ["worker"] : ["101", "10", "5", "true"], members: 1, labels: [], total: count * 1000, cells },
        { record: "heatmap_band", band: "totals", total: count * 1000, cells },
      ]
      if (holdNext) { holdNext = false; held = { response, records }; return }
      return ndjson(response, records)
    }
    ndjson(response, [])
  })
  await new Promise((resolve, reject) => { server.once("error", reject); server.listen(0, "127.0.0.1", resolve) })
  const origin = `http://127.0.0.1:${server.address().port}`
  const profile = await mkdtemp(join(tmpdir(), "b-"))
  const browser = launchBrowser(profile)
  const page = { errors: [], external: [], responses: [] }
  let socket
  try {
    socket = await pageSocket(await browserDebugPort(profile, browser))
    const cdp = cdpSession(socket)
    trackPage(socket, origin, page)
    await enablePage(cdp)
    await cdp.send("Page.addScriptToEvaluateOnNewDocument", { source: `(() => {
      Date.now = () => ${AT / 1000}
      localStorage.setItem('kronika.activity-open.processes', '1')
      localStorage.setItem('kronika.activity-open', '1')
      window.__hidden = false
      Object.defineProperty(document, 'hidden', { get: () => window.__hidden })
      window.__visibility = (hidden) => { window.__hidden = hidden; document.dispatchEvent(new Event('visibilitychange')) }
      window.__refreshTimers = new Map()
      let next = -1
      const set = window.setTimeout.bind(window), clear = window.clearTimeout.bind(window)
      window.setTimeout = (callback, milliseconds, ...args) => {
        if (milliseconds !== 15000) return set(callback, milliseconds, ...args)
        const id = next--
        window.__refreshTimers.set(id, () => callback(...args))
        return id
      }
      window.clearTimeout = (id) => window.__refreshTimers.delete(id) || clear(id)
      window.__tick = () => { const pending = [...window.__refreshTimers.values()]; window.__refreshTimers.clear(); pending.forEach(run => run()) }
    })()` })
    await cdp.send("Page.navigate", { url: `${origin}/?at=${AT}` })
    const cells = (count) => cdp.waitFor(`document.querySelectorAll('[data-testid="activity-row-totals"] svg rect').length === ${count}`, `updated ${count} heatmap cells`)
    const ready = () => cdp.waitFor(`document.querySelector('[data-testid="refresh-action"]')?.disabled === false`, "ready for refresh", 6000).catch(async (error) => { console.error('READY-DEBUG btnDisabled=' + await cdp.evaluate(`document.querySelector('[data-testid="refresh-action"]')?.disabled`) + ' timers=' + await cdp.evaluate(`window.__refreshTimers?.size`)); throw error })
    const refresh = async () => { await ready(); await cdp.evaluate(`document.querySelector('[data-testid="refresh-action"]').click()`) }
    await cells(1)
    await ready()
    const total = () => cdp.evaluate(`document.querySelector('[data-testid="activity-row-totals"] strong').innerText`)
    let previous = await total()
    for (const action of [refresh,
      async () => { await ready(); await cdp.evaluate(`window.__tick()`) },
      async () => { await ready(); await cdp.evaluate(`window.__visibility(true)`); assert.equal(await cdp.evaluate(`window.__refreshTimers.size`), 0); await cdp.evaluate(`window.__visibility(false)`) }]) {
      const expected = heatmaps.length + 1
      await action()
      await cells(expected)
      assert.notEqual(await total(), previous, "new totals are rendered")
      previous = await total()
      assert.equal(await cdp.evaluate(`new URL(location.href).searchParams.get('at')`), String(AT))
    }
    await cdp.evaluate(`document.querySelector('[data-testid="activity-toggle"]').click()`)
    const beforeClosed = heatmaps.length
    await refresh(); await ready(); await settleLayout(cdp)
    assert.equal(heatmaps.length, beforeClosed, "closed panels do not fetch")
    await cdp.evaluate(`document.querySelector('[data-testid="activity-toggle"]').click()`)
    await cells(beforeClosed + 1)
    holdNext = true
    await refresh()
    await waitForRequests(() => held !== null)
    const retained = await total()
    assert.equal(await cdp.evaluate(`document.querySelectorAll('[data-testid="activity-row-totals"] svg rect').length`), beforeClosed + 1)
    const newest = heatmaps.length + 1
    await refresh()
    await cells(newest)
    assert.notEqual(await total(), retained)
    ndjson(held.response, held.records)
    held = null
    await settleLayout(cdp)
    assert.equal(await cdp.evaluate(`document.querySelectorAll('[data-testid="activity-row-totals"] svg rect').length`), newest, "late aborted heatmap cannot replace current data")
    await cdp.send("Page.navigate", { url: `${origin}/?at=${AT}&view=pg.statements` })
    await cdp.waitFor(`document.querySelector('[data-testid="activity-pg_stat_statements"] [data-testid="activity-row"]') !== null`, "Statements Activity")
    const beforePg = heatmaps.length
    await refresh(); await cells(beforePg + 1)
    assert.equal(heatmaps.at(-1).searchParams.get("section"), "pg_stat_statements")
    assert.equal(await cdp.evaluate(`new URL(location.href).searchParams.get('at')`), String(AT))
    assert.deepEqual(page.errors, [])
    assert.deepEqual(page.external, [])
  } finally {
    held?.response.destroy()
    socket?.close()
    await stopBrowser(browser)
    server.closeAllConnections()
    await new Promise((resolve) => server.close(resolve))
    await removeBrowserProfile(profile)
  }
})

test("tab return catches up the selected hour once after loading, even across its end", { timeout: 60_000 }, async () => {
  const html = gunzipSync(await readFile(ARTIFACT))
  for (const scenario of ["same-hour", "hour-ended", "initial-busy", "refresh-busy", "navigate-pending", "historical"]) {
    const catalogs = []
    const held = []
    const answerHour = (response, hour) => {
      if (response.destroyed) return
      ndjson(response, [
        { record: "hour", from: String(hour), to: String(hour + HOUR_US - 1), available_hours: [String(HOUR - HOUR_US), String(HOUR)] },
        { record: "catalog", from: String(hour), to: String(hour + HOUR_US - 1), source_families: [] },
      ])
    }
    const server = createServer((request, response) => {
      const url = new URL(request.url ?? "/", "http://127.0.0.1")
      if (url.pathname === "/") {
        response.writeHead(200, { "Content-Type": "text/html; charset=utf-8" })
        response.end(html)
        return
      }
      if (url.pathname === "/auth/session") { response.writeHead(204); response.end(); return }
      if (url.pathname === "/api/instance-label") return answerInstanceLabel(response)
      if (url.pathname === "/api/hour") {
        const hour = Number(url.searchParams.get("from"))
        catalogs.push(hour)
        if ((["initial-busy", "navigate-pending"].includes(scenario) && catalogs.length === 1)
          || (scenario === "refresh-busy" && catalogs.length === 2)) held.push(() => answerHour(response, hour))
        else answerHour(response, hour)
        return
      }
      ndjson(response, [])
    })
    await new Promise((resolve, reject) => { server.once("error", reject); server.listen(0, "127.0.0.1", resolve) })
    const origin = `http://127.0.0.1:${server.address().port}`
    const profile = await mkdtemp(join(tmpdir(), "b-"))
    const browser = launchBrowser(profile)
    const page = { errors: [], external: [], responses: [] }
    let socket
    try {
      socket = await pageSocket(await browserDebugPort(profile, browser))
      const cdp = cdpSession(socket)
      trackPage(socket, origin, page)
      await enablePage(cdp)
      await cdp.send("Page.addScriptToEvaluateOnNewDocument", { source: `(() => {
        window.__refreshNow = ${AT / 1000}
        Date.now = () => window.__refreshNow
        window.__hidden = false
        Object.defineProperty(document, 'hidden', { get: () => window.__hidden })
        window.__visibility = (hidden) => { window.__hidden = hidden; document.dispatchEvent(new Event('visibilitychange')) }
        window.__refreshTimers = new Map()
        let next = -1
        const set = window.setTimeout.bind(window), clear = window.clearTimeout.bind(window)
        window.setTimeout = (callback, milliseconds, ...args) => {
          if (milliseconds !== 15000) return set(callback, milliseconds, ...args)
          const id = next--
          window.__refreshTimers.set(id, () => callback(...args))
          return id
        }
        window.clearTimeout = (id) => window.__refreshTimers.delete(id) || clear(id)
      })()` })
      const at = scenario === "historical" ? AT - HOUR_US : AT
      await cdp.send("Page.navigate", { url: `${origin}/?at=${at}` })
      await waitForRequests(() => catalogs.length === 1)
      const ready = () => cdp.waitFor(`document.querySelector('[data-testid="refresh-action"]')?.disabled === false`, "the settled selected hour")
      if (!["initial-busy", "navigate-pending"].includes(scenario)) await ready()
      if (scenario === "refresh-busy") {
        await cdp.evaluate(`document.querySelector('[data-testid="refresh-action"]').click()`)
        await waitForRequests(() => catalogs.length === 2)
      }
      await cdp.evaluate(`window.__visibility(true)`)
      if (scenario !== "same-hour") await cdp.evaluate(`window.__refreshNow = ${(HOUR + HOUR_US + 1000) / 1000}`)
      await cdp.evaluate(`window.__visibility(false)`)
      if (scenario === "navigate-pending") {
        await cdp.evaluate(`history.pushState({}, '', '/?at=${AT - HOUR_US}'); dispatchEvent(new PopStateEvent('popstate'))`)
        await waitForRequests(() => catalogs.length === 2)
        await ready()
        held.shift()?.()
      } else if (scenario === "initial-busy" || scenario === "refresh-busy") {
        assert.equal(catalogs.length, scenario === "initial-busy" ? 1 : 2, "busy return cannot overlap")
        held.shift()?.()
      }
      const expected = scenario === "historical" ? 1 : scenario === "refresh-busy" ? 3 : 2
      await waitForRequests(() => catalogs.length === expected)
      await ready()
      await settleLayout(cdp)
      assert.equal(catalogs.length, expected, `${scenario}: exactly one accepted catch-up`)
      assert.equal(await cdp.evaluate(`new URL(location.href).searchParams.get('at')`), String(scenario === "navigate-pending" ? AT - HOUR_US : at))
      assert.ok(catalogs.every((hour) => hour === HOUR || hour === HOUR - HOUR_US), "refresh never selects the next hour")
      if (scenario !== "same-hour") {
        await cdp.evaluate(`window.__visibility(true); window.__visibility(false)`)
        await settleLayout(cdp)
        assert.equal(catalogs.length, expected, "a finished historical hour does not refresh on every return")
        assert.equal(await cdp.evaluate(`window.__refreshTimers.size`), 0)
      }
      assert.deepEqual(page.errors, [])
      assert.deepEqual(page.external, [])
    } finally {
      socket?.close()
      await stopBrowser(browser)
      server.closeAllConnections()
      await new Promise((resolve) => server.close(resolve))
      await removeBrowserProfile(profile)
    }
  }
})

test("refresh preserves streaming progress and retries inactive catalogs without stale commits", { timeout: 60_000 }, async () => {
  const html = gunzipSync(await readFile(ARTIFACT))
  const authState = { valid: true }
  const catalogs = []
  const records = (version) => timelineRecords(HOUR).map((record) => record.record === "catalog" ? { ...record, kronika_version: version } : record)
  const finish = (response, version) => {
    if (!response.headersSent) response.writeHead(200, { "Content-Type": "application/x-ndjson" })
    response.end(`${records(version).map((record) => JSON.stringify(record)).join("\n")}\n`)
  }
  const server = createServer((request, response) => {
    const url = new URL(request.url ?? "/", "http://127.0.0.1")
    if (url.pathname === "/") {
      response.writeHead(200, { "Content-Type": "text/html; charset=utf-8" })
      response.end(html)
      return
    }
    if (url.pathname === "/auth/session") return answerSession(request, response, authState)
    if (url.pathname === "/api/instance-label") return answerInstanceLabel(response)
    if (url.pathname === "/api/hour") {
      if (url.searchParams.get("part") === "base") {
        catalogs.push(response)
        if (catalogs.length === 1) finish(response, "initial")
        return
      }
      if (url.searchParams.get("section") === "os_process_summary") return ndjson(response, processSummaryRecords(HOUR, 3, 80))
      return ndjson(response, url.searchParams.has("section") ? [] : timelineRecords(HOUR))
    }
    if (url.pathname.endsWith("/snapshot")) return ndjson(response, snapshotRecords())
    response.writeHead(404)
    response.end()
  })
  await new Promise((resolve, reject) => { server.once("error", reject); server.listen(0, "127.0.0.1", resolve) })
  const address = server.address()
  if (address === null || typeof address === "string") throw new Error("refresh inactivity server has no TCP address")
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
    await cdp.send("Page.addScriptToEvaluateOnNewDocument", { source: `(() => {
      let next = -1
      window.__refreshNow = ${AT / 1000}
      Date.now = () => window.__refreshNow
      window.__refreshTimers = new Map()
      const set = window.setTimeout.bind(window)
      const clear = window.clearTimeout.bind(window)
      window.setTimeout = (callback, milliseconds, ...args) => {
        if (milliseconds !== 15000) return set(callback, milliseconds, ...args)
        const id = next--
        window.__refreshTimers.set(id, () => callback(...args))
        return id
      }
      window.clearTimeout = (id) => window.__refreshTimers.delete(id) || clear(id)
      const fetch = window.fetch.bind(window)
      let catalogs = 0
      window.__catalogChunks = 0
      window.__abortedCatalogs = []
      window.__catalogResponses = []
      window.fetch = async (input, init = {}) => {
        const url = new URL(input instanceof Request ? input.url : String(input), location.href)
        if (url.pathname !== '/api/hour' || url.searchParams.get('part') !== 'base') return fetch(input, init)
        const ordinal = ++catalogs
        init.signal?.addEventListener('abort', () => window.__abortedCatalogs.push(ordinal), { once: true })
        // The first hung response deliberately ignores transport cancellation;
        // its eventual result still must not replace the newer committed view.
        // Avoid browser cache coalescing with this deliberately uncancellable fetch.
        const response = await fetch(input, ordinal === 3 ? { ...init, cache: 'no-store', signal: undefined } : init)
        window.__catalogResponses.push(ordinal)
        return new Response(response.body.pipeThrough(new TransformStream({ transform(chunk, controller) {
          window.__catalogChunks += 1
          controller.enqueue(chunk)
        } })), { status: response.status, headers: response.headers })
      }
    })()` })
    await cdp.send("Network.setCookie", { name: "kronika_session", url: origin, value: SESSION_COOKIE.slice(SESSION_COOKIE.indexOf("=") + 1) })
    // This test is about catalog streaming, not the activity map: the user keeps the map closed.
    await cdp.send("Page.addScriptToEvaluateOnNewDocument", { source: 'try { localStorage.setItem("kronika.activity-open.processes", "0") } catch {}' })
    await cdp.send("Page.navigate", { url: `${origin}/?at=${AT}` })
    const ready = () => cdp.waitFor(`document.querySelector('[data-testid="refresh-action"]')?.disabled === false`, "a settled refresh", 15_000)
    const tickRefresh = async () => {
      await cdp.waitFor(`window.__refreshTimers.size === 1`, "one live refresh ticker")
      await cdp.evaluate(`(() => {
        window.__refreshNow += 15000
        const callbacks = [...window.__refreshTimers.values()]
        window.__refreshTimers.clear()
        for (const callback of callbacks) callback()
      })()`)
      await settleLayout(cdp)
    }
    const progress = async (response) => {
      const before = await cdp.evaluate(`window.__catalogChunks`)
      if (!response.headersSent) response.writeHead(200, { "Content-Type": "application/x-ndjson" })
      response.write("\n")
      await cdp.waitFor(`window.__catalogChunks > ${before}`, "catalog stream progress")
    }
    await ready()
    await cdp.evaluate(`document.querySelector('[data-testid="help-trigger"]').click()`)
    await tickRefresh()
    await waitForRequests(() => catalogs.length === 2)
    for (let interval = 0; interval < 4; interval += 1) {
      await progress(catalogs[1])
      await tickRefresh()
      assert.equal(catalogs.length, 2, "progressing catalog must not restart after thirty seconds")
      assert.equal(catalogs[1].destroyed, false)
    }
    finish(catalogs[1], "streamed")
    await ready()
    await cdp.waitFor(`document.querySelector('[data-testid="help-version"]')?.textContent.includes('streamed')`, "the long stream committed")

    await tickRefresh()
    await waitForRequests(() => catalogs.length === 3)
    await tickRefresh()
    assert.equal(catalogs.length, 3, "a pre-header request remains alive before its inactivity deadline")
    await tickRefresh()
    await waitForRequests(() => catalogs.length === 4)
    assert.equal(await cdp.evaluate(`window.__abortedCatalogs.includes(3)`), true)
    finish(catalogs[3], "recovered")
    await ready()
    await cdp.waitFor(`document.querySelector('[data-testid="help-version"]')?.textContent.includes('recovered')`, "pre-header inactivity recovered")
    finish(catalogs[2], "obsolete")
    await cdp.waitFor(`window.__catalogResponses.includes(3)`, "the cancelled response arrived late")
    await settleLayout(cdp)
    assert.equal(await cdp.evaluate(`document.querySelector('[data-testid="help-version"]')?.textContent.includes('recovered')`), true)

    await tickRefresh()
    await waitForRequests(() => catalogs.length === 5)
    await progress(catalogs[4])
    await tickRefresh()
    assert.equal(catalogs.length, 5)
    await tickRefresh()
    await waitForRequests(() => catalogs.length === 6 && catalogs[4].destroyed)
    finish(catalogs[5], "body-recovered")
    await ready()
    await cdp.waitFor(`document.querySelector('[data-testid="help-version"]')?.textContent.includes('body-recovered')`, "body inactivity recovered")
    assert.deepEqual(page.errors, [])
    assert.deepEqual(page.external, [])
  } finally {
    socket?.close()
    await stopBrowser(browser)
    server.closeAllConnections()
    await new Promise((resolve) => server.close(resolve))
    await removeBrowserProfile(profile)
  }
})
