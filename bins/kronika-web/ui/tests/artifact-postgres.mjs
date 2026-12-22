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
  browserIsAuthenticated,
  cdpSession,
  enablePage,
  HOUR,
  HOUR_US,
  launchBrowser,
  ndjson,
  pageSocket,
  removeBrowserProfile,
  requestRecord,
  SEGMENT,
  SESSION_COOKIE,
  stopBrowser,
  trackPage,
  unauthorized,
  waitForRequests,
} from "./artifact-browser.mjs"
import {
  assertSearchChipHierarchyMatrix,
  assertSearchControlContained,
  settleLayout,
  viewportDockGeometry,
  viewportTableGeometry,
} from "./artifact-geometry.mjs"
import {
  aggregateRelationHistoryRecords,
  answerHeatmap,
  answerSnapshotNeighbor,
  relationRecords,
  snapshotRecords,
  systemSnapshotRecords,
  timelineRecords,
} from "./artifact-records.mjs"
import { sourceTimelineRecords, viewportActivityHistory, viewportActivityRows, viewportActivityTimeline } from "./artifact-system-records.mjs"

test("tablespace rollups keep exact history, URL drill, Back, search, and narrow geometry", { timeout: 60_000 }, async () => {
  const html = gunzipSync(await readFile(ARTIFACT))
  const requests = []
  const authState = { valid: true }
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
      response.end(JSON.stringify({ record: "instance_label", database: "artifact_db" }))
      return
    }
    if (url.pathname === "/api/snapshot/neighbor") return answerSnapshotNeighbor(url, response)
    if (url.pathname === "/api/heatmap") return answerHeatmap(url, response)
    if (url.pathname === "/api/catalog") return ndjson(response, [])
    if (url.pathname === "/api/hour") return ndjson(response, url.searchParams.has("group") ? aggregateRelationHistoryRecords(url) : timelineRecords(HOUR))
    if (url.pathname === `/api/segments/${SEGMENT}/snapshot`) return ndjson(response, relationRecords(url, "single"))
    response.writeHead(404)
    response.end()
  })
  await new Promise((resolve, reject) => {
    server.once("error", reject)
    server.listen(0, "127.0.0.1", resolve)
  })
  const address = server.address()
  if (address === null || typeof address === "string") throw new Error("relation chart server has no TCP address")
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
    await cdp.send("Emulation.setDeviceMetricsOverride", { deviceScaleFactor: 1, height: 768, mobile: false, width: 1366 })
    await cdp.send("Network.setCookie", { name: "kronika_session", url: origin, value: SESSION_COOKIE.slice(SESSION_COOKIE.indexOf("=") + 1) })
    await cdp.send("Page.navigate", { url: `${origin}/?at=${AT}&view=pg.indexes&level=tablespace&pg_lens=state&find=tablespace%3Afast_ssd` })
    await cdp.waitFor(`document.querySelectorAll('[data-testid="pg-indexes-table"] .entity-row').length === 1`, "the tablespace index aggregate")
    const summary = await cdp.evaluate(`(() => ({
      cells: [...document.querySelector('[data-testid="pg-indexes-table"] .entity-row').querySelectorAll('[role="cell"]')].map((cell) => cell.textContent),
      levels: [...document.querySelectorAll('nav.lensbar button')].map((button) => button.textContent),
    }))()`)
    assert.equal(summary.cells[0], "fast_ssd")
    assert.match(summary.cells[1], /363/)
    assert.deepEqual(summary.levels.slice(0, 4), ["Indexes", "Schemas", "Databases", "Tablespaces"])
    const snapshots = requests.filter(({ path, query }) => path === `/api/segments/${SEGMENT}/snapshot` && new URLSearchParams(query).get("group") === "tablespace")
    assert.ok(snapshots.some(({ query }) => new URLSearchParams(query).get("search") === "tablespace:fast_ssd"), JSON.stringify(snapshots))

    const comparisonStart = requests.length
    await cdp.evaluate(`(() => {
      const input = document.querySelector('[data-testid="table-filter"]')
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value").set.call(input, "(tablespace:fast_ssd or tablespace:archive) and (size > 100.000MB or scan_rate>10/s)")
      input.dispatchEvent(new InputEvent("input", { bubbles: true, data: "(tablespace:fast_ssd or tablespace:archive) and (size > 100.000MB or scan_rate>10/s)", inputType: "insertFromPaste" }))
      input.form.requestSubmit()
    })()`)
    const groupedBoolean = "(tablespace:fast_ssd OR tablespace:archive) AND (size>100MB OR scan_rate>10/s)"
    await cdp.waitFor(`new URL(location.href).searchParams.get("find") === ${JSON.stringify(groupedBoolean)} && document.querySelector('[data-testid="search-chips"]')?.textContent.includes("Size · > 100 MB") === true`, "the hidden-lens grouped boolean chips")
    await waitForRequests(() => requests.slice(comparisonStart).some(({ query }) => new URLSearchParams(query).get("search") === groupedBoolean))
    const comparisonRequest = requests.slice(comparisonStart).find(({ query }) => new URLSearchParams(query).get("search") === groupedBoolean)
    assert.notEqual(comparisonRequest, undefined)
    const comparisonQuery = new URLSearchParams(comparisonRequest.query)
    assert.equal(comparisonQuery.get("group"), "tablespace")
    assert.equal(comparisonQuery.getAll("field").includes("main_fork_bytes"), false)
    const comparisonChip = await cdp.evaluate(`(() => {
      const chip = document.querySelector('[data-testid="search-chips"] [title="size>100MB"]').parentElement
      return {
        label: chip.querySelector("button").getAttribute("aria-label"),
        text: chip.textContent,
        title: chip.querySelector("[title]")?.getAttribute("title"),
      }
    })()`)
    assert.equal(comparisonChip.title, "size>100MB")
    assert.match(comparisonChip.label, /Remove Size: > 100 MB/)
    assert.match(comparisonChip.text, /Size · > 100 MB/)

    const mixedStart = requests.length
    await cdp.evaluate(`(() => {
      const input = document.querySelector('[data-testid="table-filter"]')
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value").set.call(input, "tablespace:fast_ssd OR size>100MB")
      input.dispatchEvent(new InputEvent("input", { bubbles: true, data: "tablespace:fast_ssd OR size>100MB", inputType: "insertFromPaste" }))
      input.form.requestSubmit()
    })()`)
    await cdp.waitFor(`document.querySelector('[data-testid="search-error"] mark')?.textContent === "OR"`, "the grouped mixed OR span")
    assert.match(await cdp.evaluate(`document.querySelector('[data-testid="search-error"]')?.textContent ?? ""`), /cannot mix names or text with metrics/)
    assert.equal(await cdp.evaluate(`new URL(location.href).searchParams.get("find")`), groupedBoolean)
    assert.equal(requests.slice(mixedStart).some(({ query }) => new URLSearchParams(query).get("search") === "tablespace:fast_ssd OR size>100MB"), false)

    const invalidStart = requests.length
    const retainedRow = await cdp.evaluate(`document.querySelector('[data-testid="pg-indexes-table"] .entity-row').textContent`)
    await cdp.evaluate(`(() => {
      const input = document.querySelector('[data-testid="table-filter"]')
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value").set.call(input, "size>=100MB")
      input.dispatchEvent(new InputEvent("input", { bubbles: true, data: "size>=100MB", inputType: "insertFromPaste" }))
      input.form.requestSubmit()
    })()`)
    await cdp.waitFor(`document.querySelector('[data-testid="search-error"] mark')?.textContent === ">="`, "the atomic unsupported operator span")
    assert.equal(await cdp.evaluate(`new URL(location.href).searchParams.get("find")`), groupedBoolean)
    assert.equal(await cdp.evaluate(`document.querySelector('[data-testid="pg-indexes-table"] .entity-row').textContent`), retainedRow)
    assert.equal(requests.slice(invalidStart).some(({ query }) => query.includes("size%3E%3D") || query.includes("size%3E=")), false)

    await assertSearchControlContained(cdp, "Indexes comparison search", '[data-search-surface="pg_stat_user_indexes"]')
    await cdp.evaluate(`document.querySelector('[data-testid="locale-ru"]').click()`)
    await cdp.send("Emulation.setDeviceMetricsOverride", { deviceScaleFactor: 1, height: 640, mobile: false, width: 360 })
    await settleLayout(cdp)
    const narrowComparison = await cdp.evaluate(`(() => ({
      chip: document.querySelector('[data-testid="search-chips"]')?.textContent ?? "",
      overflow: document.documentElement.scrollWidth > document.documentElement.clientWidth,
    }))()`)
    assert.match(narrowComparison.chip, /Size · > 100 MB/)
    assert.match(narrowComparison.chip, /OR/)
    assert.equal(narrowComparison.overflow, false)
    await cdp.evaluate(`document.querySelector('[aria-label="Синтаксис и поля поиска"]').click()`)
    await cdp.waitFor(`document.querySelector('[data-testid="search-help"]') !== null`, "the RU grouped-search help")
    assert.match(await cdp.evaluate(`document.querySelector('[data-testid="search-help"]')?.textContent ?? ""`), /оператор OR не может объединять текстовые условия с условиями по метрикам/)
    await cdp.send("Input.dispatchKeyEvent", { type: "keyDown", key: "Escape", code: "Escape", windowsVirtualKeyCode: 27 })
    await cdp.send("Input.dispatchKeyEvent", { type: "keyUp", key: "Escape", code: "Escape", windowsVirtualKeyCode: 27 })
    await cdp.waitFor(`document.querySelector('[data-testid="search-help"]') === null`, "the RU grouped-search help closed")
    for (const width of [800, 1280]) {
      await cdp.send("Emulation.setDeviceMetricsOverride", { deviceScaleFactor: 1, height: 768, mobile: false, width })
      await settleLayout(cdp)
      await assertSearchControlContained(cdp, `RU grouped search at ${width}`, '[data-search-surface="pg_stat_user_indexes"]')
    }
    await cdp.evaluate(`document.querySelector('[data-testid="locale-en"]').click()`)
    for (const width of [360, 800, 1280]) {
      await cdp.send("Emulation.setDeviceMetricsOverride", { deviceScaleFactor: 1, height: width === 360 ? 640 : 768, mobile: false, width })
      await settleLayout(cdp)
      await assertSearchControlContained(cdp, `EN grouped search at ${width}`, '[data-search-surface="pg_stat_user_indexes"]')
    }
    await assertSearchChipHierarchyMatrix(cdp, "grouped search chip hierarchy")
    await cdp.send("Emulation.setDeviceMetricsOverride", { deviceScaleFactor: 1, height: 768, mobile: false, width: 1366 })
    await cdp.evaluate(`document.querySelector('[aria-label="Clear the filter"]').click()`)
    await cdp.waitFor(`new URL(location.href).searchParams.get("find") === null`, "comparison clear")
    await cdp.evaluate(`document.querySelector('[data-testid="pg-indexes-table"] .entity-row').click()`)
    await cdp.waitFor(`document.querySelector('[data-testid="pg-relation-detail"]') !== null`, "the aggregate detail")
    assert.equal(await cdp.evaluate(`document.querySelector('[data-testid="pg-relation-detail"] .uplot-host') === null`), true)
    const detailText = await cdp.evaluate(`document.querySelector('[data-testid="pg-relation-detail"]').textContent`)
    assert.match(detailText, /fast_ssd/)
    assert.match(detailText, /1663/)
    await cdp.evaluate(`document.querySelectorAll('.inspector-tabs button')[1].click()`)
    await cdp.waitFor(`document.querySelector('.inspector-chart-slot .pg-metric-history .uplot-host canvas') !== null`, "the aggregate history Chart")
    await settleLayout(cdp)

    const historyRequests = requests.filter(({ path, query }) => path === "/api/hour" && new URLSearchParams(query).has("group"))
    assert.equal(historyRequests.length, 1, JSON.stringify(historyRequests))
    const query = new URLSearchParams(historyRequests[0].query)
    assert.equal(query.get("group"), "tablespace")
    assert.equal(query.get("where.tablespace_oid"), "1663")
    assert.equal(query.get("where.datid"), null)
    assert.equal(query.get("where.schemaname"), null)
    assert.equal(query.get("type_id"), null)
    assert.deepEqual(query.getAll("field"), ["index_count", "invalid_count", "unready_count", "unique_count", "primary_count", "exclusion_count"])
    const layout = await cdp.evaluate(`(() => {
      const slot = document.querySelector('.inspector-chart-slot')
      const chart = slot.querySelector('.uplot-host')
      const plot = slot.querySelector('.u-over')
      const table = document.querySelector('[data-testid="pg-indexes-table"]')
      const selectors = [...slot.querySelectorAll('.history-selector button')]
      return {
        chartWidth: chart.getBoundingClientRect().width,
        slotWidth: slot.getBoundingClientRect().width,
        plotWidth: plot.getBoundingClientRect().width,
        tableWidth: table.getBoundingClientRect().width,
        overflow: document.documentElement.scrollWidth > document.documentElement.clientWidth,
        selectors: selectors.map((button) => button.textContent),
      }
    })()`)
    assert.ok(layout.chartWidth > 250 && layout.chartWidth <= layout.slotWidth, JSON.stringify(layout))
    assert.ok(layout.plotWidth > 176, JSON.stringify(layout))
    assert.ok(layout.tableWidth >= 500, JSON.stringify(layout))
    assert.equal(layout.overflow, false)
    assert.equal(layout.selectors.length, 6)
    assert.equal(await cdp.evaluate(`document.querySelector('[data-testid="inspector-chart"] [data-testid="timeline-metric-select"]') === null`), true)
    assert.ok(Math.abs(await cdp.evaluate(`document.querySelector('.timeline-preview').getBoundingClientRect().height`) - 196) <= .5)
    assert.equal(await cdp.evaluate(`document.querySelector('[data-testid="pg-relation-detail"] .chart-expand, [role="dialog"].uplot-expanded') === null`), true)
    await cdp.evaluate(`document.querySelectorAll('.inspector-tabs button')[0].click()`)
    await cdp.waitFor(`document.querySelector('[data-testid="inspector"][data-panel="detail"]') !== null`, "the aggregate Detail restored")
    await cdp.evaluate(`document.querySelector('[data-testid="pg-relation-drill"]').click()`)
    await cdp.waitFor(`new URL(location.href).searchParams.get('level') === null && new URL(location.href).searchParams.get('tablespace_oid') === '1663'`, "the exact tablespace member URL")
    await cdp.waitFor(`document.querySelectorAll('[data-testid="pg-indexes-table"] .entity-row').length === 1`, "the tablespace members")
    const memberRequests = requests.filter(({ path, query }) => path === `/api/segments/${SEGMENT}/snapshot` && new URLSearchParams(query).get("where.tablespace_oid") === "1663")
    assert.ok(memberRequests.length > 0, JSON.stringify(requests))
    await cdp.evaluate(`history.back()`)
    await cdp.waitFor(`new URL(location.href).searchParams.get('level') === 'tablespace' && document.querySelector('[data-testid="pg-relation-detail"]') !== null`, "the selected tablespace restored by Back")
    await cdp.send("Emulation.setDeviceMetricsOverride", { deviceScaleFactor: 1, height: 844, mobile: false, width: 390 })
    await settleLayout(cdp)
    const narrow = await cdp.evaluate(`(() => ({
      clientWidth: document.documentElement.clientWidth,
      scrollWidth: document.documentElement.scrollWidth,
      buttons: [...document.querySelectorAll('nav.lensbar .lens-tabs button')].map((button) => ({ text: button.textContent, width: button.getBoundingClientRect().width })),
    }))()`)
    assert.ok(narrow.scrollWidth <= narrow.clientWidth, JSON.stringify(narrow))
    assert.deepEqual(narrow.buttons.map(({ text }) => text), ["Indexes", "Schemas", "Databases", "Tablespaces"])
    assert.equal(narrow.buttons.every(({ width }) => width > 55), true, JSON.stringify(narrow))
    assert.deepEqual(page.errors, [])
    assert.deepEqual(page.external, [])
  } finally {
    socket?.close()
    await stopBrowser(browser)
    await new Promise((resolve) => server.close(resolve))
    await removeBrowserProfile(profile)
  }
})

test("PostgreSQL is unavailable without current telemetry and returns for a stored hour", { timeout: 60_000 }, async () => {
  const html = gunzipSync(await readFile(ARTIFACT))
  const authState = { valid: true }
  const requests = []
  let historical = false
  const server = createServer((request, response) => {
    const url = new URL(request.url ?? "/", "http://127.0.0.1")
    requests.push(requestRecord(request, url))
    if (url.pathname === "/") {
      response.writeHead(200, { "Content-Type": "text/html; charset=utf-8" })
      response.end(html)
      return
    }
    if (url.pathname === "/auth/session") return answerSession(request, response, authState)
    if (url.pathname === "/api/instance-label") return answerInstanceLabel(response)
    if (url.pathname.startsWith("/api/") && !browserIsAuthenticated(request, authState)) return unauthorized(response)
    if (url.pathname === "/api/snapshot/neighbor") return answerSnapshotNeighbor(url, response)
    if (url.pathname === "/api/heatmap") return answerHeatmap(url, response)
    if (url.pathname === "/api/catalog") return ndjson(response, [])
    if (url.pathname === "/api/hour") return ndjson(response, sourceTimelineRecords(historical))
    if (url.pathname === `/api/segments/${SEGMENT}/snapshot`) {
      const sections = url.searchParams.getAll("section")
      return ndjson(response, sections.includes("pg_stat_activity") ? snapshotRecords() : systemSnapshotRecords())
    }
    response.writeHead(404)
    response.end()
  })
  await new Promise((resolve, reject) => {
    server.once("error", reject)
    server.listen(0, "127.0.0.1", resolve)
  })
  const address = server.address()
  if (address === null || typeof address === "string") throw new Error("source browser server has no TCP address")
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
    await cdp.send("Emulation.setDeviceMetricsOverride", { deviceScaleFactor: 1, height: 768, mobile: false, width: 1024 })
    await cdp.send("Network.setCookie", { name: "kronika_session", url: origin, value: SESSION_COOKIE.slice(SESSION_COOKIE.indexOf("=") + 1) })
    await cdp.send("Page.navigate", { url: `${origin}/?at=${AT}&view=pg.overview` })
    // Neither configured nor recorded: the PostgreSQL deep link lands on Host and the tab is absent.
    await cdp.waitFor(`document.querySelector('.system-main') !== null && new URL(location.href).searchParams.get('view') === "host"`, "the Host fallback for a PostgreSQL deep link", 15_000)
    const unavailable = await cdp.evaluate(`(() => ({
      tabs: [...document.querySelectorAll('.source-tabs button')].map((button) => button.textContent.trim()),
      pgPanels: document.querySelectorAll('.section-bar__tabs, .pg-overview, [data-testid^="pg-"]').length,
      pgHealth: document.querySelector('[data-primary]')?.textContent.includes('PostgreSQL') ?? false,
    }))()`)
    assert.deepEqual(unavailable, { tabs: ["Host", "Processes", "Events"], pgHealth: false, pgPanels: 0 })
    await cdp.evaluate(`([...document.querySelectorAll('.source-tabs button')].find((button) => button.textContent.trim() === 'Host')).click()`)
    await cdp.waitFor(`document.querySelector('.system-main') !== null`, "the Host destination", 15_000)
    await cdp.waitFor(`document.querySelector('[data-testid="use-toggle-cpu"]') !== null`, "the cpu ledger row", 15_000)
    await cdp.evaluate(`(() => { const toggle = document.querySelector('[data-testid="use-toggle-cpu"]'); if (toggle && toggle.getAttribute("aria-expanded") !== "true") toggle.click() })()`)
    await cdp.waitFor(`document.querySelector('[data-testid="system-metric-cpu_used_cores"]') !== null`, "the host CPU cards", 15_000)
    await cdp.evaluate(`document.querySelector('[data-testid="system-metric-cpu_used_cores"]').click()`)
    await cdp.waitFor(`document.querySelector('[data-testid="system-cpu-composition"] .u-over') !== null`, "the CPU composition history")
    await cdp.evaluate(`document.querySelector('[data-testid="system-cpu-composition-all"]').click()`)
    await cdp.waitFor(`document.querySelector('[data-testid="system-cpu-composition-all"]')?.getAttribute("aria-pressed") === "true"`, "the whole CPU composition")
    await cdp.evaluate(`(() => {
      const plot = document.querySelector('[data-testid="system-cpu-composition"] .u-over')
      const bounds = plot.getBoundingClientRect()
      const clientX = bounds.left + (${AT} - ${HOUR}) / ${HOUR_US} * bounds.width
      const clientY = bounds.top + bounds.height / 2
      plot.dispatchEvent(new MouseEvent("mouseover", { bubbles: true, clientX, clientY }))
      plot.dispatchEvent(new MouseEvent("mousemove", { bubbles: true, clientX, clientY }))
    })()`)
    await cdp.waitFor(`(() => {
      const chart = document.querySelector('[data-testid="system-cpu-composition"]')
      const tooltip = chart?.querySelector('.chart-tooltip')
      const host = chart?.querySelector('.uplot-host')
      if (chart === null || tooltip === null || host === null) return false
      window.__kronikaCpuChart = { axes: chart.querySelectorAll('.u-axis').length, label: host.getAttribute('aria-label'), tooltip: tooltip.textContent }
      return true
    })()`, "the CPU composition tooltip")
    const cpuChart = await cdp.evaluate(`window.__kronikaCpuChart`)
    assert.equal(cpuChart.axes, 3)
    for (const label of ["CPU used, cores", "CPU cores", "User CPU", "System CPU", "IRQ", "I/O wait", "Steal", "Idle"]) {
      assert.match(cpuChart.label, new RegExp(label))
      assert.match(cpuChart.tooltip, new RegExp(label))
    }
    assert.equal(await cdp.evaluate(`document.documentElement.scrollWidth <= document.documentElement.clientWidth`), true)
    historical = true
    await cdp.send("Page.navigate", { url: `${origin}/?at=${AT}&view=pg.overview` })
    await cdp.waitFor(`document.querySelector('.section-bar__tabs') !== null && document.querySelectorAll('.source-tabs button')[2]?.getAttribute('aria-current') === "page"`, "the stored PostgreSQL hour", 15_000)
    assert.equal(await cdp.evaluate(`document.querySelectorAll('.source-tabs button')[2].disabled`), false)
    assert.deepEqual(page.errors, [])
    assert.deepEqual(page.external, [])
  } finally {
    socket?.close()
    await stopBrowser(browser)
    await new Promise((resolve) => server.close(resolve))
    await removeBrowserProfile(profile)
  }
})

test("PostgreSQL detail dock stays inside the viewport", { timeout: 60_000 }, async () => {
  const html = gunzipSync(await readFile(ARTIFACT))
  const authState = { valid: true }
  const requests = []
  const fixture = viewportActivityRows(new URL("http://fixture/snapshot"))
  assert.equal(fixture[0]?.layout?.logical_name, "pg_stat_activity")
  assert.equal(fixture.length, 121)
  const server = createServer((request, response) => {
    const url = new URL(request.url ?? "/", "http://127.0.0.1")
    requests.push(`${url.pathname}?${url.searchParams}`)
    if (url.pathname === "/") {
      response.writeHead(200, { "Content-Type": "text/html; charset=utf-8" })
      response.end(html)
      return
    }
    if (url.pathname === "/auth/session") return answerSession(request, response, authState)
    if (url.pathname === "/api/instance-label") return answerInstanceLabel(response)
    if (url.pathname.startsWith("/api/") && !browserIsAuthenticated(request, authState)) return unauthorized(response)
    if (url.pathname === "/api/snapshot/neighbor") return answerSnapshotNeighbor(url, response)
    if (url.pathname === "/api/heatmap") return answerHeatmap(url, response)
    if (url.pathname === "/api/catalog") return ndjson(response, [])
    if (url.pathname === "/api/hour") {
      return ndjson(response, url.searchParams.get("section") === "pg_stat_activity"
        ? viewportActivityHistory(url)
        : viewportActivityTimeline())
    }
    if (url.pathname === `/api/segments/${SEGMENT}/snapshot`) return ndjson(response, viewportActivityRows(url))
    response.writeHead(404)
    response.end()
  })
  await new Promise((resolve, reject) => {
    server.once("error", reject)
    server.listen(0, "127.0.0.1", resolve)
  })
  const address = server.address()
  if (address === null || typeof address === "string") throw new Error("viewport browser server has no TCP address")
  const origin = `http://127.0.0.1:${address.port}`
  const profile = await mkdtemp(join(tmpdir(), "b-"))
  const browser = launchBrowser(profile)
  const page = { errors: [], external: [], responses: [] }
  const measurements = []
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
    await cdp.send("Page.navigate", { url: `${origin}/?at=${AT}&view=pg.activity` })
    await cdp.waitFor(`document.querySelector('[data-testid="pg-activity-table"]') !== null`, "the viewport activity table", 15_000)
    await waitForRequests(() => requests.some((value) => value.startsWith(`/api/segments/${SEGMENT}/snapshot?`)))
    await cdp.waitFor(`document.querySelector('[data-testid="pg-activity-table"] .entity-row') !== null`, "the viewport activity rows", 15_000)

    for (const [width, height] of [[800, 600], [1280, 882], [1366, 768], [960, 882], [390, 480]]) {
      await cdp.send("Emulation.setDeviceMetricsOverride", { deviceScaleFactor: 1, height, mobile: false, width })
      await settleLayout(cdp)
      await cdp.evaluate(`document.querySelector('.inspector-close')?.click()`)
      await cdp.waitFor(`document.querySelector('[data-testid="pg-detail"]') === null`, `${width}x${height} closed detail`)
      await cdp.evaluate(`(() => {
        const scroll = document.querySelector('[data-testid="pg-activity-table"] .entity-scroll')
        scroll.scrollLeft = Math.min(211, scroll.scrollWidth - scroll.clientWidth)
        scroll.scrollTop = Math.min(184, scroll.scrollHeight - scroll.clientHeight)
      })()`)
      await settleLayout(cdp)
      const before = await cdp.evaluate(viewportTableGeometry())
      assert.equal(before.table.scrollAxis, "both", `${width}x${height} dense table axis: ${JSON.stringify(before)}`)
      assert.equal(before.table.overflowY, "auto", `${width}x${height} dense vertical owner: ${JSON.stringify(before)}`)
      assert.equal(before.table.vertical, true, `${width}x${height} dense vertical overflow: ${JSON.stringify(before)}`)
      assert.ok(before.table.scrollHeight > before.table.clientHeight, `${width}x${height} dense scroll range: ${JSON.stringify(before)}`)
      await cdp.evaluate(`(() => {
        const scroll = document.querySelector('[data-testid="pg-activity-table"] .entity-scroll')
        const row = [...document.querySelectorAll('[data-testid="pg-activity-table"] .entity-row')].find((candidate) => {
          const bounds = candidate.getBoundingClientRect()
          const viewport = scroll.getBoundingClientRect()
          return bounds.top >= viewport.top && bounds.bottom <= viewport.bottom
        })
        row.click()
      })()`)
      await cdp.waitFor(`document.querySelector('[data-testid="pg-detail"]') !== null`, `${width}x${height} detail dock`, 15_000)
      await settleLayout(cdp)
      const opened = await cdp.evaluate(viewportDockGeometry())

      assert.equal(opened.selectedPid, before.visiblePid, `${width}x${height} selected activity row`)
      if (before.table.scrollWidth > before.table.clientWidth + 1) {
        assert.ok(Math.abs(opened.table.scrollLeft - before.table.scrollLeft) <= 1, `${width}x${height} horizontal scroll on open: ${JSON.stringify({ before, opened })}`)
      }
      assert.ok(Math.abs(opened.table.scrollTop - before.table.scrollTop) <= 1, `${width}x${height} vertical scroll on open: ${JSON.stringify({ before, opened })}`)
      if (width > 1000) {
        assert.ok(Math.abs(opened.layout.top - before.layout.top) <= 1, `${width}x${height} docked workspace top: ${JSON.stringify({ before, opened })}`)
        assert.ok(Math.abs(opened.dock.bottom - before.layout.bottom) <= 1, `${width}x${height} dock preserves workspace bottom: ${JSON.stringify({ before, opened })}`)
        assert.ok(opened.layout.bottom <= opened.dock.top + 1 && opened.table.height > 0, `${width}x${height} dock follows the table without overlap: ${JSON.stringify({ before, opened })}`)
      } else {
        assert.ok(Math.abs(opened.layout.height - before.layout.height) <= 1, `${width}x${height} overlay row height: ${JSON.stringify({ before, opened })}`)
        assert.ok(opened.table.height > 0 && opened.table.height <= before.table.height + 1, `${width}x${height} overlay table remains usable when controls wrap: ${JSON.stringify({ before, opened })}`)
        assert.ok(Math.abs(opened.table.bottom - before.table.bottom) <= 1, `${width}x${height} overlay table bottom: ${JSON.stringify({ before, opened })}`)
      }
      if (width <= 1000) {
        assert.ok(Math.abs(opened.table.width - before.table.width) <= 1, `${width}x${height} overlay table width: ${JSON.stringify({ before, opened })}`)
      }
      assert.ok(opened.document.scrollHeight <= opened.document.clientHeight + 1, `${width}x${height} document height: ${JSON.stringify(opened)}`)
      if (width > 760) assert.ok(opened.table.bottom <= opened.document.clientHeight + 1, `${width}x${height} reachable table rail: ${JSON.stringify(opened)}`)
      if (before.table.scrollWidth > before.table.clientWidth + 1) {
        assert.ok(opened.table.scrollWidth > opened.table.clientWidth, `${width}x${height} horizontal table: ${JSON.stringify(opened)}`)
        assert.ok(opened.table.scrollLeft > 0, `${width}x${height} horizontal scroll remains usable: ${JSON.stringify(opened)}`)
      }
      assert.ok(opened.dock.top >= -1 && opened.dock.bottom <= height + 1 && opened.dock.left >= -1 && opened.dock.right <= width + 1, `${width}x${height} dock bounds: ${JSON.stringify(opened)}`)
      const detailOverflows = opened.body.scrollHeight > opened.body.clientHeight

      await cdp.evaluate(`(() => { const body = document.querySelector('.inspector-body'); body.scrollTop = body.scrollHeight })()`)
      await settleLayout(cdp)
      const scrolled = await cdp.evaluate(viewportDockGeometry())
      if (detailOverflows) assert.ok(scrolled.body.scrollTop > 0, `${width}x${height} detail scroll: ${JSON.stringify(scrolled)}`)
      assert.ok(Math.abs(scrolled.table.scrollTop - before.table.scrollTop) <= 1, `${width}x${height} independent table scroll: ${JSON.stringify({ before, scrolled })}`)
      assert.ok(scrolled.header.top >= scrolled.dock.top - 1 && scrolled.header.bottom <= scrolled.dock.bottom + 1, `${width}x${height} sticky header: ${JSON.stringify(scrolled)}`)
      assert.ok(scrolled.close.top >= scrolled.dock.top - 1 && scrolled.close.bottom <= scrolled.dock.bottom + 1, `${width}x${height} visible close: ${JSON.stringify(scrolled)}`)
      assert.ok(scrolled.lastDetail.top >= scrolled.body.top - 1 && scrolled.lastDetail.bottom <= scrolled.body.bottom + 1, `${width}x${height} reachable detail fields: ${JSON.stringify(scrolled)}`)

      await cdp.evaluate(`([...document.querySelectorAll('.inspector-tabs button')].find((button) => button.textContent === 'Chart')).click()`)
      await cdp.waitFor(`document.querySelector('.inspector-chart-slot .uplot-figure') !== null`, `${width}x${height} detail chart`, 15_000)
      await settleLayout(cdp)
      const chartTab = await cdp.evaluate(`(() => {
        const body = document.querySelector('.inspector-body').getBoundingClientRect()
        const chart = document.querySelector('.inspector-chart-slot .uplot-figure').getBoundingClientRect()
        return { body: { bottom: body.bottom, left: body.left, right: body.right, top: body.top }, chart: { bottom: chart.bottom, height: chart.height, left: chart.left, right: chart.right, top: chart.top } }
      })()`)
      assert.ok(chartTab.chart.height >= 180 && chartTab.chart.height <= 220, `${width}x${height} chart cap: ${JSON.stringify(chartTab)}`)
      assert.ok(chartTab.chart.left >= chartTab.body.left - 1 && chartTab.chart.right <= chartTab.body.right + 1, `${width}x${height} chart inside the Inspector: ${JSON.stringify(chartTab)}`)

      await cdp.evaluate(`document.querySelector('.inspector-close').click()`)
      await cdp.waitFor(`document.querySelector('[data-testid="pg-detail"]') === null`, `${width}x${height} detail close`)
      const closed = await cdp.evaluate(viewportTableGeometry())
      assert.ok(Math.abs(closed.table.scrollLeft - before.table.scrollLeft) <= 1, `${width}x${height} horizontal scroll on close: ${JSON.stringify({ before, closed })}`)
      assert.ok(Math.abs(closed.table.scrollTop - before.table.scrollTop) <= 1, `${width}x${height} vertical scroll on close: ${JSON.stringify({ before, closed })}`)
      await cdp.evaluate(`(() => { const scroll = document.querySelector('[data-testid="pg-activity-table"] .entity-scroll'); scroll.focus(); scroll.scrollLeft = scroll.scrollWidth })()`)
      const rail = await cdp.evaluate(`(() => { const scroll = document.querySelector('[data-testid="pg-activity-table"] .entity-scroll'); return { active: document.activeElement === scroll, clientWidth: scroll.clientWidth, left: scroll.scrollLeft, scrollWidth: scroll.scrollWidth } })()`)
      assert.equal(rail.active, true, `${width}x${height} focusable rail`)
      assert.ok(rail.left >= rail.scrollWidth - rail.clientWidth - 1, `${width}x${height} rightmost columns: ${JSON.stringify(rail)}`)
      measurements.push({ height, width, before, opened, scrolled: { bodyScrollTop: scrolled.body.scrollTop, headerTop: scrolled.header.top } })
    }
    assert.deepEqual(page.errors, [])
    assert.deepEqual(page.external, [])
    process.stdout.write(`${JSON.stringify({ measurements }, null, 2)}\n`)
  } finally {
    socket?.close()
    await stopBrowser(browser)
    await new Promise((resolve) => server.close(resolve))
    await removeBrowserProfile(profile)
  }
})
