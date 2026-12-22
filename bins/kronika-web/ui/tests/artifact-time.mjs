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
  BEFORE_AT,
  browserDebugPort,
  browserIsAuthenticated,
  cdpSession,
  delay,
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
  switchZone,
  trackPage,
  unauthorized,
  waitForRequests,
} from "./artifact-browser.mjs"
import { settleLayout } from "./artifact-geometry.mjs"
import {
  answerHeatmap,
  answerSnapshotNeighbor,
  planRecords,
  postgresSummaryRecords,
  snapshotRecords,
  snapshotRecordsAt,
  statementRecords,
  timelineRecords,
  VADV_TEXT_PLAN,
} from "./artifact-records.mjs"

test("display timezone and human chart precision stay global", { timeout: 60_000 }, async () => {
  const html = gunzipSync(await readFile(ARTIFACT))
  const requests = []
  const authState = { valid: true }
  let heldPostgresSummary = null
  let postgresSummaryRequested
  const postgresSummaryRequest = new Promise((resolve) => { postgresSummaryRequested = resolve })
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
    if (url.pathname === "/api/snapshot/neighbor") return answerSnapshotNeighbor(url, response)
    if (url.pathname === "/api/heatmap") return answerHeatmap(url, response)
    if (url.pathname === "/api/catalog") return ndjson(response, [])
    if (url.pathname === "/api/hour") {
      const hour = Number(url.searchParams.get("from") ?? HOUR)
      if (url.searchParams.get("section") === "postgresql_summary") {
        // A scope change re-requests the summary; the superseded request was aborted by the page.
        heldPostgresSummary = { hour, response }
        postgresSummaryRequested()
        return
      }
      const records = timelineRecords(hour).map((record) => record.record === "point" && record.series === "os_health" && record.ts === String(AT)
        ? { ...record, value: 41.729068244136855 }
        : record)
      return ndjson(response, records)
    }
    if (url.pathname === `/api/segments/${SEGMENT}/snapshot`) {
      const sections = url.searchParams.getAll("section")
      if (sections.includes("pg_store_plans")) return ndjson(response, planRecords())
      const statements = sections.includes("pg_stat_statements")
      // Like the server, the workload scope keeps the collector's own statement
      // off the page and reports it in the page trailer.
      const workload = url.searchParams.get("scope") === "workload"
      return ndjson(response, statements
        ? statementRecords(true, workload ? 1 : 2, false, workload ? 1 : 2).map((record) => record.record === "snapshot_page"
            ? { ...record, excluded: workload ? "1" : "0" }
            : record.record !== "row" ? record : {
              ...record,
              values: record.values.map((stored, index) => index === 1
                ? record.ordinal === "91" ? "101" : "102"
                : index === 7 && record.ordinal !== "91" ? "/* kronika:1.0.0 statements */ select monitor" : stored),
            })
        : snapshotRecords())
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
  const result = { errors: [], external: [], responses: [] }
  let socket
  try {
    const debugPort = await browserDebugPort(profile, browser)
    socket = await pageSocket(debugPort)
    const cdp = cdpSession(socket)
    trackPage(socket, origin, result)
    await enablePage(cdp)
    await cdp.send("Emulation.setDeviceMetricsOverride", { deviceScaleFactor: 1, height: 800, mobile: false, width: 1280 })
    await cdp.send("Emulation.setTimezoneOverride", { timezoneId: "Europe/Moscow" })
    await cdp.send("Network.setCookie", {
      name: "kronika_session",
      url: origin,
      value: SESSION_COOKIE.slice(SESSION_COOKIE.indexOf("=") + 1),
    })
    await cdp.send("Page.navigate", { url: `${origin}/?at=${AT}&view=pg.statements` })
    await cdp.waitFor(`document.querySelectorAll('[data-testid="pg-statements-table"] .entity-row').length === 1`, "the workload Statements path", 15_000)
    await settleLayout(cdp)

    const defaultScope = await cdp.evaluate(`(() => ({
      activity: document.querySelector('[data-testid="activity-pg_stat_statements"]') !== null,
      checked: document.querySelector('[data-testid="statement-monitor-scope"] input')?.checked,
      count: document.querySelector('[data-testid="statement-monitor-count"]')?.textContent,
      rows: document.querySelectorAll('[data-testid="pg-statements-table"] .entity-row').length,
      status: document.querySelector('[data-testid="pg-statements-table"] [data-testid="table-status"]')?.textContent,
      summary: document.querySelector('[data-summary-fact="active_statements"]') !== null,
    }))()`)
    assert.deepEqual({ ...defaultScope, status: undefined }, { activity: true, checked: false, count: "hidden: 1", rows: 1, status: undefined, summary: false })
    assert.match(defaultScope.status, /Loaded 1 of 1/)
    assert.equal(requests.filter(({ path, query }) => path === `/api/segments/${SEGMENT}/snapshot` && new URLSearchParams(query).get("scope") === "workload").length, 1, JSON.stringify(requests.map(({ path, query }) => path + query)))

    await cdp.evaluate(`document.querySelector('[data-testid="locale-ru"]').click()`)
    await cdp.waitFor(`document.documentElement.lang === "ru"`, "the Russian statement scope")
    await cdp.send("Emulation.setDeviceMetricsOverride", { deviceScaleFactor: 1, height: 800, mobile: false, width: 360 })
    await cdp.send("Emulation.setTouchEmulationEnabled", { enabled: true, maxTouchPoints: 5 })
    await settleLayout(cdp)
    const narrowScope = await cdp.evaluate(`(() => {
      const scope = document.querySelector('[data-testid="statement-monitor-scope"]')
      const label = scope.querySelector('span:not([data-testid])').getBoundingClientRect()
      const count = scope.querySelector('[data-testid="statement-monitor-count"]').getBoundingClientRect()
      const bounds = scope.getBoundingClientRect()
      const toolbar = scope.closest('[data-search-surface]').getBoundingClientRect()
      const query = document.querySelector('[data-testid="pg-statements-table"] [data-field="query"] .entity-value')
      const row = document.querySelector('[data-testid="pg-statements-table"] .entity-row')
      const header = document.querySelector('[data-testid="pg-statements-table"] .entity-head')
      const style = (element) => {
        const computed = getComputedStyle(element)
        return { family: computed.fontFamily, size: parseFloat(computed.fontSize), weight: computed.fontWeight }
      }
      const heights = [...document.querySelectorAll('[data-testid^="statement-lens-"]'), document.querySelector('[data-testid="mobile-search-open"]'), row, header]
        .filter(Boolean).map((element) => ({ name: element.dataset.testid ?? element.className, height: element.getBoundingClientRect().height }))
      return {
        bounds: { left: bounds.left, right: bounds.right },
        coarse: matchMedia('(pointer: coarse)').matches,
        sameLine: count.top < label.bottom && count.left >= label.right,
        documentOverflow: document.documentElement.scrollWidth > document.documentElement.clientWidth,
        heights,
        human: style(scope.querySelector('span:not([data-testid])')),
        query: style(query),
        toolbar: { left: toolbar.left, right: toolbar.right },
      }
    })()`)
    assert.equal(narrowScope.coarse, true, JSON.stringify(narrowScope))
    assert.equal(narrowScope.documentOverflow, false, JSON.stringify(narrowScope))
    assert.equal(narrowScope.sameLine, true, JSON.stringify(narrowScope))
    assert.equal(narrowScope.query.size, 12, JSON.stringify(narrowScope))
    assert.match(narrowScope.query.family, /JetBrains Mono/)
    assert.equal(narrowScope.query.weight, "400")
    assert.equal(narrowScope.human.size, 12, JSON.stringify(narrowScope))
    assert.match(narrowScope.human.family, /IBM Plex Sans/)
    assert.ok(narrowScope.heights.every(({ height }) => height >= 44), JSON.stringify(narrowScope))
    assert.ok(narrowScope.bounds.left >= narrowScope.toolbar.left - 1 && narrowScope.bounds.right <= narrowScope.toolbar.right + 1, JSON.stringify(narrowScope))
    await cdp.evaluate(`document.querySelector('[data-testid="locale-en"]').click()`)
    await cdp.waitFor(`document.documentElement.lang === "en"`, "the English statement scope")
    await cdp.send("Emulation.setDeviceMetricsOverride", { deviceScaleFactor: 1, height: 800, mobile: false, width: 1280 })
    await settleLayout(cdp)
    await cdp.evaluate(`document.querySelector('[data-testid="statement-monitor-scope"] input').click()`)
    await cdp.waitFor(`document.querySelectorAll('[data-testid="pg-statements-table"] .entity-row').length === 2 && document.querySelector('[data-testid="activity-pg_stat_statements"] [data-testid="activity-toggle"]')?.getAttribute("aria-expanded") === "false"`, "the Statements collector-query scope")
    assert.equal(await cdp.evaluate(`document.querySelector('[data-testid="statement-monitor-count"]')?.textContent`), "shown")

    const postgresSummaryRequests = () => requests.filter(({ path, query }) => path === "/api/hour" && new URLSearchParams(query).get("section") === "postgresql_summary")
    await postgresSummaryRequest
    // The summary follows the same scope as the table: first the workload, then every statement.
    await waitForRequests(() => postgresSummaryRequests().length === 2)
    assert.deepEqual(postgresSummaryRequests().map(({ query }) => new URLSearchParams(query).get("scope")), ["workload", null])
    assert.notEqual(heldPostgresSummary, null)
    assert.equal(await cdp.evaluate(`document.querySelectorAll('[data-testid="pg-statements-table"] .entity-row').length >= 1`), true)
    ndjson(heldPostgresSummary.response, postgresSummaryRecords(heldPostgresSummary.hour))
    heldPostgresSummary = null
    await cdp.waitFor(`document.querySelector('[data-summary-fact="active_statements"] strong')?.textContent === "3 · 60%"`, "the PostgreSQL statement context")
    await cdp.send("Emulation.setDeviceMetricsOverride", { deviceScaleFactor: 1, height: 720, mobile: false, width: 320 })
    await settleLayout(cdp)
    const mobileSummary = await cdp.evaluate(`(() => {
      // S8a: the lens bar is a tile head; the summary and its legend sit inside one trailing wrapper.
      const bar = document.querySelector('.pg-table-workspace > .pg-lens-head')
      const summary = bar.querySelector('.process-summary-inline').getBoundingClientRect()
      const legend = bar.querySelector('.process-summary-inline').nextElementSibling.getBoundingClientRect()
      return {
        documentOverflow: document.documentElement.scrollWidth > document.documentElement.clientWidth,
        verticalOverlap: Math.min(summary.bottom, legend.bottom) - Math.max(summary.top, legend.top),
      }
    })()`)
    assert.equal(mobileSummary.documentOverflow, false, JSON.stringify(mobileSummary))
    assert.ok(mobileSummary.verticalOverlap > 0, JSON.stringify(mobileSummary))
    await cdp.send("Emulation.setDeviceMetricsOverride", { deviceScaleFactor: 1, height: 800, mobile: false, width: 1280 })
    await settleLayout(cdp)
    await cdp.evaluate(`document.querySelector('[data-testid="statement-lens-per_call"]').click()`)
    await cdp.waitFor(`document.querySelector('[data-summary-fact="execution_per_call"]') !== null`, "the local statement lens context")
    assert.equal(postgresSummaryRequests().length, 2)
    await cdp.evaluate(`([...document.querySelectorAll('.section-bar__tabs button')].find((button) => button.textContent === "Tables")).click()`)
    await cdp.waitFor(`document.querySelector('[data-summary-fact="scan_methods"]') !== null`, "the table context")
    assert.equal(postgresSummaryRequests().length, 2)
    await cdp.evaluate(`([...document.querySelectorAll('.section-bar__tabs button')].find((button) => button.textContent === "Databases")).click()`)
    await cdp.waitFor(`document.querySelector('[data-summary-fact="rollbacks"] strong')?.textContent === "20%"`, "the database context")
    assert.equal(postgresSummaryRequests().length, 2)
    await cdp.evaluate(`document.querySelector('[data-testid="hour-timeline"] input.chart-navigator').focus()`)
    await cdp.send("Input.dispatchKeyEvent", { code: "ArrowLeft", key: "ArrowLeft", type: "keyDown", windowsVirtualKeyCode: 37 })
    await cdp.send("Input.dispatchKeyEvent", { code: "ArrowLeft", key: "ArrowLeft", type: "keyUp", windowsVirtualKeyCode: 37 })
    await cdp.waitFor(`new URL(location.href).searchParams.get("at") === "${BEFORE_AT}" && document.querySelector('[data-summary-fact="rollbacks"] strong')?.textContent === "10%"`, "the local PostgreSQL cursor context")
    assert.equal(postgresSummaryRequests().length, 2)
    await cdp.evaluate(`window.dispatchEvent(new KeyboardEvent("keydown", { bubbles: true, key: "ArrowRight" }))`)
    await cdp.waitFor(`new URL(location.href).searchParams.get("at") === "${AT}"`, "the restored PostgreSQL cursor")
    await cdp.waitFor(`document.querySelector('button[title="Refresh"]')?.disabled === false`, "the refresh action")
    await cdp.evaluate(`document.querySelector('button[title="Refresh"]').click()`)
    await waitForRequests(() => postgresSummaryRequests().length === 3)
    assert.equal(postgresSummaryRequests().length, 3)
    await cdp.evaluate(`([...document.querySelectorAll('.section-bar__tabs button')].find((button) => button.textContent === "Statements")).click()`)
    await cdp.waitFor(`document.querySelectorAll('[data-testid="pg-statements-table"] .entity-row').length >= 1`, "the restored Statements path")

    await cdp.waitFor(`document.querySelector('[data-testid="activity-toggle"]')?.getAttribute("aria-expanded") === "false"`, "the collapsed activity ledger")
    assert.equal(requests.filter(({ path }) => path.startsWith("/api/heatmap")).length, 0)
    let statementSnapshotsBeforeActivity = requests.filter(({ path }) => path.includes("/snapshot")).length
    await cdp.evaluate(`document.querySelector('[data-testid="activity-toggle"]').click()`)
    await cdp.waitFor(`document.querySelectorAll('[data-testid="activity-pg_stat_statements"] [data-testid="activity-row"]').length === 2`, "the ranked activity ledger", 15_000)
    assert.ok(requests.filter(({ path }) => path.startsWith("/api/heatmap")).length >= 1)
    assert.equal(requests.filter(({ path, query }) => path.includes("/snapshot") && new URLSearchParams(query).get("first_match") === "1").length, 0)
    const ledger = await cdp.evaluate(`(() => ({
      top: document.querySelector('[data-testid="activity-top-count"]')?.textContent ?? "",
      totals: document.querySelector('[data-testid="activity-row-totals"]') !== null,
      others: document.querySelector('[data-testid="activity-row-others"]')?.textContent ?? "",
      cells: document.querySelectorAll('[data-testid="activity-row"] rect').length,
      help: document.querySelectorAll('[data-testid="activity-pg_stat_statements"] .help-dot').length,
      labels: [...document.querySelectorAll('[data-testid="activity-pg_stat_statements"] [data-testid="activity-row"] > span[title]')].map((row) => row.getAttribute("title")),
    }))()`)
    assert.equal(ledger.totals, true)
    assert.match(ledger.top, /2/)
    assert.match(ledger.others, /1/)
    assert.equal(ledger.cells, 6)
    assert.ok(ledger.help >= 3)
    assert.deepEqual(ledger.labels, ["select artifact_exact_context", "/* kronika:1.0.0 statements */ select monitor"])
    await cdp.evaluate(`document.querySelector('[data-testid="locale-ru"]').click()`)
    await cdp.waitFor(`document.documentElement.lang === "ru"`, "the Russian Activity previews")
    assert.deepEqual(await cdp.evaluate(`[...document.querySelectorAll('[data-testid="activity-pg_stat_statements"] [data-testid="activity-row"] > span[title]')].map((row) => row.getAttribute("title"))`), ["select artifact_exact_context", "/* kronika:1.0.0 statements */ select monitor"])
    await cdp.evaluate(`document.querySelector('[data-testid="locale-en"]').click()`)
    await cdp.waitFor(`document.documentElement.lang === "en"`, "the English Activity previews")
    // The ledger follows the same scope as the table: hiding Kronika's queries reranks without them.
    const heatmapScopes = () => requests.filter(({ path }) => path.startsWith("/api/heatmap")).map(({ query }) => new URLSearchParams(query).get("scope"))
    assert.ok(heatmapScopes().every((scope) => scope === null), JSON.stringify(heatmapScopes()))
    await cdp.evaluate(`document.querySelector('[data-testid="statement-monitor-scope"] input').click()`)
    await cdp.waitFor(`document.querySelectorAll('[data-testid="activity-pg_stat_statements"] [data-testid="activity-row"]').length === 1 && document.querySelectorAll('[data-testid="pg-statements-table"] .entity-row').length === 1`, "the workload-only ledger", 15_000)
    assert.equal(heatmapScopes().at(-1), "workload")
    assert.deepEqual(await cdp.evaluate(`[...document.querySelectorAll('[data-testid="activity-pg_stat_statements"] [data-testid="activity-row"] > span[title]')].map((row) => row.getAttribute("title"))`), ["select artifact_exact_context"])
    await cdp.evaluate(`document.querySelector('[data-testid="statement-monitor-scope"] input').click()`)
    await cdp.waitFor(`document.querySelectorAll('[data-testid="activity-pg_stat_statements"] [data-testid="activity-row"]').length === 2 && document.querySelectorAll('[data-testid="pg-statements-table"] .entity-row').length === 2`, "the restored full ledger", 15_000)
    // Each scope change reloaded the page once; the ledger itself never asks for rows.
    assert.equal(requests.filter(({ path }) => path.includes("/snapshot")).length, statementSnapshotsBeforeActivity + 2)
    statementSnapshotsBeforeActivity += 2
    await cdp.evaluate(`document.querySelector('[data-testid="activity-cut-wal_bytes"]').click()`)
    await cdp.waitFor(`document.querySelector('[data-testid="activity-cut-wal_bytes"]')?.getAttribute("aria-pressed") === "true"`, "the WAL cut")
    await cdp.waitFor(`document.querySelectorAll('[data-testid="activity-pg_stat_statements"] [data-testid="activity-row"]').length === 2`, "the reranked ledger", 15_000)
    await cdp.evaluate(`document.querySelector('[data-testid="activity-maximize"]').click()`)
    await cdp.waitFor(`document.querySelector('[data-testid="activity-overlay"]') !== null`, "the full-screen ledger")
    await cdp.evaluate(`document.querySelector('[data-testid="activity-top-50"]').click()`)
    await cdp.waitFor(`document.querySelector('[data-testid="activity-top-50"]')?.getAttribute("aria-pressed") === "true"`, "the 50-row limit")
    await cdp.waitFor(`document.querySelectorAll('[data-testid="activity-overlay"] [data-testid="activity-row"]').length === 2`, "the reloaded full-screen ledger", 15_000)
    await cdp.evaluate(`window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }))`)
    await cdp.waitFor(`document.querySelector('[data-testid="activity-overlay"]') === null`, "the inline ledger")
    await cdp.evaluate(`document.querySelector('[data-testid="activity-cut-exec_time"]').click()`)
    await cdp.waitFor(`document.querySelector('[data-testid="activity-cut-exec_time"]')?.getAttribute("aria-pressed") === "true"`, "the restored default cut")
    await cdp.evaluate(`document.querySelector('[data-testid="activity-toggle"]').click()`)
    await cdp.waitFor(`document.querySelector('[data-testid="activity-toggle"]')?.getAttribute("aria-expanded") === "false"`, "the ledger collapsed again")
    assert.equal(requests.filter(({ path }) => path.includes("/snapshot")).length, statementSnapshotsBeforeActivity)
    assert.equal(requests.filter(({ path, query }) => path.includes("/snapshot") && new URLSearchParams(query).get("first_match") === "1").length, 0)

    await cdp.evaluate(`([...document.querySelectorAll('.section-bar__tabs button')].find((button) => button.textContent === "Plans")).click()`)
    await cdp.waitFor(`document.querySelectorAll('[data-testid="pg-plans-table"] .entity-row').length === 1`, "the Plans table behind Activity", 15_000)
    await cdp.waitFor(`document.querySelector('[data-testid="activity-pg_store_plans"] [data-testid="activity-toggle"]')?.getAttribute("aria-expanded") === "false"`, "the collapsed Plan Activity ledger")
    const planSnapshotsBeforeActivity = requests.filter(({ path }) => path.includes("/snapshot")).length
    const planHeatmapsBeforeActivity = requests.filter(({ path, query }) => path === "/api/heatmap" && new URLSearchParams(query).get("section") === "pg_store_plans").length
    await cdp.evaluate(`document.querySelector('[data-testid="activity-pg_store_plans"] [data-testid="activity-toggle"]').click()`)
    await cdp.waitFor(`document.querySelectorAll('[data-testid="activity-pg_store_plans"] [data-testid="activity-row"]').length === 2`, "the ranked Plan Activity ledger", 15_000)
    const planLabels = await cdp.evaluate(`[...document.querySelectorAll('[data-testid="activity-pg_store_plans"] [data-testid="activity-row"] > span[title]')].map((row) => row.getAttribute("title"))`)
    assert.deepEqual(planLabels, [VADV_TEXT_PLAN.replace(/\s+/g, " ").trim().slice(0, 240), "Plan ID 78"])
    assert.equal(requests.filter(({ path }) => path.includes("/snapshot")).length, planSnapshotsBeforeActivity)
    assert.equal(requests.filter(({ path, query }) => path === "/api/heatmap" && new URLSearchParams(query).get("section") === "pg_store_plans").length, planHeatmapsBeforeActivity + 1)
    await cdp.evaluate(`document.querySelector('[data-testid="locale-ru"]').click()`)
    await cdp.waitFor(`document.documentElement.lang === "ru"`, "the Russian Plan Activity previews")
    assert.deepEqual(await cdp.evaluate(`[...document.querySelectorAll('[data-testid="activity-pg_store_plans"] [data-testid="activity-row"] > span[title]')].map((row) => row.getAttribute("title"))`), planLabels)
    await cdp.evaluate(`document.querySelector('[data-testid="locale-en"]').click()`)
    await cdp.waitFor(`document.documentElement.lang === "en"`, "the English Plan Activity previews")
    assert.equal(requests.filter(({ path }) => path.includes("/snapshot")).length, planSnapshotsBeforeActivity)
    await cdp.evaluate(`([...document.querySelectorAll('.section-bar__tabs button')].find((button) => button.textContent === "Statements")).click()`)
    await cdp.waitFor(`document.querySelectorAll('[data-testid="pg-statements-table"] .entity-row').length >= 1`, "the Statements table after Plan Activity")
    const browserMode = await cdp.evaluate(`(() => ({
      at: new URL(location.href).searchParams.get("at"),
      cursor: document.querySelector('[data-testid="cursor-time"]')?.textContent ?? "",
      hour: document.querySelector('[data-testid="hour-picker-trigger"]')?.textContent ?? "",
      overflow: document.documentElement.scrollWidth > document.documentElement.clientWidth || document.querySelector(".topbar").scrollWidth > document.querySelector(".topbar").clientWidth,
      status: document.querySelector('[data-testid="pg-statements-table"] [data-testid="table-status"]')?.textContent ?? "",
      zone: document.querySelector('[data-testid="timezone-select"]')?.getAttribute("data-value"),
      zoneLabel: document.querySelector('[data-testid="timezone-value"]')?.textContent ?? "",
      zoneSelectors: document.querySelectorAll('[data-testid="timezone-select"]').length,
    }))()`)
    assert.equal(browserMode.at, String(AT))
    assert.equal(browserMode.zone, "browser")
    assert.equal(browserMode.zoneLabel, "Local")
    assert.equal(browserMode.zoneSelectors, 1)
    assert.match(browserMode.cursor, /08:30:00/)
    assert.match(browserMode.hour, /08:00–09:00/)
    assert.match(browserMode.status, /08:30:00/)
    assert.doesNotMatch(browserMode.status, /\b\d{2}[./]\d{2}[./]2026\b/)
    for (const output of [browserMode.cursor, browserMode.hour, browserMode.status]) {
      assert.doesNotMatch(output, /GMT|UTC|\.\d{3}(?!\d)/)
    }
    assert.equal(browserMode.overflow, false)

    const apiBeforeSwitch = requests.filter(({ path }) => path.startsWith("/api/")).length
    await switchZone(cdp, "utc")
    await cdp.waitFor(`document.querySelector('[data-testid="timezone-select"]')?.getAttribute("data-value") === "utc" && document.querySelector('[data-testid="cursor-time"]')?.textContent.includes("05:30:00") === true`, "the UTC display mode")
    const utcMode = await cdp.evaluate(`(() => ({
      at: new URL(location.href).searchParams.get("at"),
      cursor: document.querySelector('[data-testid="cursor-time"]')?.textContent ?? "",
      hour: document.querySelector('[data-testid="hour-picker-trigger"]')?.textContent ?? "",
      status: document.querySelector('[data-testid="pg-statements-table"] [data-testid="table-status"]')?.textContent ?? "",
      zone: document.querySelector('[data-testid="timezone-select"]')?.getAttribute("data-value"),
      zoneLabel: document.querySelector('[data-testid="timezone-value"]')?.textContent ?? "",
    }))()`)
    assert.equal(utcMode.at, String(AT))
    assert.equal(utcMode.zone, "utc")
    assert.equal(utcMode.zoneLabel, "UTC")
    assert.match(utcMode.cursor, /05:30:00/)
    assert.match(utcMode.hour, /05:00–06:00/)
    assert.match(utcMode.status, /05:30:00/)
    assert.doesNotMatch(utcMode.status, /\b\d{2}[./]\d{2}[./]2026\b/)
    for (const output of [utcMode.cursor, utcMode.hour, utcMode.status]) {
      assert.doesNotMatch(output, /GMT|UTC|\.\d{3}(?!\d)/)
    }
    assert.equal(requests.filter(({ path }) => path.startsWith("/api/")).length, apiBeforeSwitch)
    await switchZone(cdp, "browser")
    await cdp.waitFor(`document.querySelector('[data-testid="timezone-value"]')?.textContent === "Local" && document.querySelector('[data-testid="cursor-time"]')?.textContent.includes("08:30:00") === true`, "the Browser display restore")
    await cdp.send("Page.reload")
    await cdp.waitFor(`document.querySelector('[data-testid="timezone-select"]')?.getAttribute("data-value") === "browser" && document.querySelector('[data-testid="timezone-value"]')?.textContent === "Local" && document.querySelector('[data-testid="cursor-time"]')?.textContent.includes("08:30:00") === true`, "the persisted Browser display", 15_000)

    await cdp.evaluate(`document.querySelector('[data-testid="process-tab"]').click()`)
    await cdp.waitFor(`document.querySelector('[data-testid="process-tab"]')?.getAttribute("aria-current") === "page"`, "the Processes history destination")
    assert.equal(await cdp.evaluate(`new URL(location.href).searchParams.get("view")`), null)
    await cdp.evaluate(`(() => {
      const navigator = document.querySelector('[data-testid="hour-timeline"] input.chart-navigator')
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value").set.call(navigator, "2")
      navigator.dispatchEvent(new Event("input", { bubbles: true }))
    })()`)
    await cdp.waitFor(`new URL(location.href).searchParams.get("at") === "${BEFORE_AT}"`, "the exact replacement cursor")
    await cdp.evaluate(`history.back()`)
    await cdp.waitFor(`new URL(location.href).searchParams.get("at") === "${AT}" && new URL(location.href).searchParams.get("view") === "pg.statements"`, "the exact back selection")
    await cdp.evaluate(`history.forward()`)
    await cdp.waitFor(`new URL(location.href).searchParams.get("at") === "${BEFORE_AT}" && new URL(location.href).searchParams.get("view") === null`, "the exact forward selection")
    assert.equal(await cdp.evaluate(`document.querySelector('[data-testid="timezone-select"]')?.getAttribute("data-value")`), "browser")
    assert.equal(await cdp.evaluate(`document.documentElement.scrollWidth <= document.documentElement.clientWidth`), true)
    assert.deepEqual(result.errors, [])
    assert.deepEqual(result.external, [])
  } finally {
    socket?.close()
    await stopBrowser(browser)
    await new Promise((resolve) => server.close(resolve))
    await removeBrowserProfile(profile)
  }
})

test.skip("legacy fullscreen uPlot is replaced by the shared Inspector", { timeout: 60_000 }, async () => {
  const html = gunzipSync(await readFile(ARTIFACT))
  const authState = { valid: true }
  const startFinding = {
    record: "finding", logical_name: "pg_stat_statements", kind: "spike", type_id: "1002003",
    field_ordinal: 11, row_ordinal: "998", ts: String(HOUR + 1),
  }
  const nearEndFinding = {
    record: "finding", logical_name: "pg_stat_statements", kind: "spike", type_id: "1002003",
    field_ordinal: 11, row_ordinal: "997", ts: String(HOUR + Math.floor(HOUR_US * 0.895)),
  }
  const endFinding = {
    record: "finding", logical_name: "pg_stat_statements", kind: "spike", type_id: "1002003",
    field_ordinal: 11, row_ordinal: "999", ts: String(HOUR + HOUR_US - 1),
  }
  const server = createServer((request, response) => {
    const url = new URL(request.url ?? "/", "http://127.0.0.1")
    if (url.pathname === "/") {
      response.writeHead(200, { "Content-Type": "text/html; charset=utf-8" })
      response.end(html)
      return
    }
    if (url.pathname === "/auth/session") return answerSession(request, response, authState)
    if (url.pathname.startsWith("/api/") && !browserIsAuthenticated(request, authState)) return unauthorized(response)
    if (url.pathname === "/api/snapshot/neighbor") return answerSnapshotNeighbor(url, response)
    if (url.pathname === "/api/heatmap") return answerHeatmap(url, response)
    if (url.pathname === "/api/catalog") return ndjson(response, [])
    if (url.pathname === "/api/hour") return ndjson(response, [
      ...timelineRecords().filter(({ record }) => record !== "finding"),
      startFinding,
      nearEndFinding,
      endFinding,
    ])
    if (url.pathname.startsWith("/api/")) return ndjson(response, [])
    response.writeHead(404)
    response.end()
  })
  await new Promise((resolve, reject) => {
    server.once("error", reject)
    server.listen(0, "127.0.0.1", resolve)
  })
  const address = server.address()
  if (address === null || typeof address === "string") throw new Error("expanded-chart browser server has no TCP address")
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
    const viewports = [
      { height: 768, label: "desktop", mobile: false, width: 1366 },
      { height: 768, label: "iPad landscape", mobile: true, width: 1194 },
      { height: 844, label: "phone", mobile: true, width: 390 },
    ]
    for (const viewport of viewports) {
      await cdp.send("Emulation.setDeviceMetricsOverride", {
        deviceScaleFactor: 1,
        height: viewport.height,
        mobile: viewport.mobile,
        width: viewport.width,
      })
      await cdp.send("Page.navigate", { url: `${origin}/?at=${AT}` })
      await cdp.waitFor(`document.querySelectorAll('[data-testid="hour-timeline"] .marker-button').length >= 2`, `${viewport.label} timeline markers`, 15_000)
      await settleLayout(cdp)
      const before = await cdp.evaluate(`(() => {
        document.documentElement.style.overflow = "visible"
        document.body.style.overflow = "auto"
        document.body.style.minHeight = "200vh"
        window.scrollTo(0, 120)
        return { body: document.body.style.overflow, root: document.documentElement.style.overflow, scrollY }
      })()`)
      assert.equal(before.body, "auto", viewport.label)
      assert.equal(before.root, "visible", viewport.label)
      assert.ok(Math.abs(before.scrollY - 120) <= 1, `${viewport.label}: ${JSON.stringify(before)}`)
      await cdp.evaluate(`document.querySelector('[data-testid="hour-timeline"] .chart-expand').click()`)
      await cdp.waitFor(`document.querySelector('[data-testid="hour-timeline"][role="dialog"].uplot-expanded') !== null`, `${viewport.label} expanded timeline`)
      await settleLayout(cdp)
      const geometry = await cdp.evaluate(`(() => {
        const dialog = document.querySelector('[data-testid="hour-timeline"][role="dialog"]')
        const header = dialog.querySelector("figcaption")
        const title = header.querySelector(".chart-series-labels")
        const current = header.querySelector(".chart-current")
        const control = header.querySelector(".chart-expand")
        const markers = [...dialog.querySelectorAll('[data-testid="chart-marker-track"] .marker-button')]
        const lastMarker = markers.at(-1)
        const bounds = (node) => {
          const rect = node.getBoundingClientRect()
          return { bottom: rect.bottom, height: rect.height, left: rect.left, right: rect.right, top: rect.top, width: rect.width }
        }
        const intersects = (left, right) => Math.max(left.left, right.left) < Math.min(left.right, right.right)
          && Math.max(left.top, right.top) < Math.min(left.bottom, right.bottom)
        const headerRect = bounds(header)
        const titleRect = bounds(title)
        const currentRect = bounds(current)
        const controlRect = bounds(control)
        const dialogRect = bounds(dialog)
        const markerRect = bounds(lastMarker)
        const markerRects = markers.map(bounds)
        const markersOverlap = markerRects.some((left, index) => markerRects.slice(index + 1).some((right) => intersects(left, right)))
        const hit = [[markerRect.left + 2, (markerRect.top + markerRect.bottom) / 2],
          [(markerRect.left + markerRect.right) / 2, (markerRect.top + markerRect.bottom) / 2],
          [markerRect.right - 2, (markerRect.top + markerRect.bottom) / 2]].every(([x, y]) =>
          document.elementsFromPoint(x, y).some((node) => node === lastMarker || lastMarker.contains(node)))
        return {
          actionCount: dialog.querySelectorAll(".chart-expand, .chart-close").length,
          activeIsControl: document.activeElement === control,
          bodyOverflow: getComputedStyle(document.body).overflow,
          control: controlRect,
          current: currentRect,
          currentControlOverlap: intersects(currentRect, controlRect),
          dialog: dialogRect,
          header: headerRect,
          hit,
          horizontalOverflow: document.documentElement.scrollWidth > document.documentElement.clientWidth,
          lastMarker: markerRect,
          lastMarkerCount: Number(lastMarker.dataset.markerCount),
          markerCount: markers.reduce((count, marker) => count + Number(marker.dataset.markerCount), 0),
          markerControlOverlap: intersects(markerRect, controlRect),
          markersOverlap,
          rootAnchor: getComputedStyle(document.documentElement).overflowAnchor,
          rootOverflow: getComputedStyle(document.documentElement).overflow,
          scrollY,
          title: titleRect,
          titleControlOverlap: intersects(titleRect, controlRect),
          titleCurrentOverlap: intersects(titleRect, currentRect),
          viewport: { height: innerHeight, width: innerWidth },
        }
      })()`)
      assert.equal(geometry.actionCount, 1, `${viewport.label}: ${JSON.stringify(geometry)}`)
      assert.equal(geometry.activeIsControl, true, `${viewport.label}: ${JSON.stringify(geometry)}`)
      assert.equal(geometry.rootAnchor, "none", `${viewport.label}: ${JSON.stringify(geometry)}`)
      assert.equal(geometry.rootOverflow, "hidden", `${viewport.label}: ${JSON.stringify(geometry)}`)
      assert.equal(geometry.bodyOverflow, "hidden", `${viewport.label}: ${JSON.stringify(geometry)}`)
      assert.equal(geometry.scrollY, before.scrollY, `${viewport.label}: ${JSON.stringify(geometry)}`)
      assert.equal(geometry.horizontalOverflow, false, `${viewport.label}: ${JSON.stringify(geometry)}`)
      assert.equal(geometry.currentControlOverlap, false, `${viewport.label}: ${JSON.stringify(geometry)}`)
      assert.equal(geometry.titleControlOverlap, false, `${viewport.label}: ${JSON.stringify(geometry)}`)
      assert.equal(geometry.titleCurrentOverlap, false, `${viewport.label}: ${JSON.stringify(geometry)}`)
      assert.equal(geometry.markerControlOverlap, false, `${viewport.label}: ${JSON.stringify(geometry)}`)
      assert.equal(geometry.markersOverlap, false, `${viewport.label}: ${JSON.stringify(geometry)}`)
      assert.equal(geometry.hit, true, `${viewport.label}: ${JSON.stringify(geometry)}`)
      assert.equal(geometry.lastMarkerCount, 2, `${viewport.label}: ${JSON.stringify(geometry)}`)
      assert.equal(geometry.markerCount, 3, `${viewport.label}: ${JSON.stringify(geometry)}`)
      assert.ok(geometry.control.width >= 44 && geometry.control.height >= 44, `${viewport.label}: ${JSON.stringify(geometry)}`)
      assert.ok(geometry.title.width > 0 && geometry.current.width > 0, `${viewport.label}: ${JSON.stringify(geometry)}`)
      assert.ok(geometry.title.left >= geometry.header.left - 1 && geometry.title.right <= geometry.header.right + 1, `${viewport.label}: ${JSON.stringify(geometry)}`)
      assert.ok(geometry.current.left >= geometry.header.left - 1 && geometry.current.right <= geometry.header.right + 1, `${viewport.label}: ${JSON.stringify(geometry)}`)
      assert.ok(geometry.control.left >= geometry.header.left - 1 && geometry.control.right <= geometry.header.right + 1, `${viewport.label}: ${JSON.stringify(geometry)}`)
      assert.ok(geometry.lastMarker.top >= geometry.header.bottom - 1, `${viewport.label}: ${JSON.stringify(geometry)}`)
      assert.ok(geometry.lastMarker.right <= geometry.control.left - 8, `${viewport.label}: ${JSON.stringify(geometry)}`)
      assert.ok(geometry.lastMarker.left >= geometry.dialog.left && geometry.lastMarker.right <= geometry.dialog.right, `${viewport.label}: ${JSON.stringify(geometry)}`)
      assert.ok(Math.abs(geometry.dialog.left) <= 1 && Math.abs(geometry.dialog.top) <= 1, `${viewport.label}: ${JSON.stringify(geometry)}`)
      assert.ok(geometry.dialog.width >= geometry.viewport.width - 1 && geometry.dialog.height >= geometry.viewport.height - 1, `${viewport.label}: ${JSON.stringify(geometry)}`)

      await cdp.send("Input.dispatchMouseEvent", { type: "mouseWheel", x: Math.floor(viewport.width / 2), y: Math.floor(viewport.height / 2), deltaX: 0, deltaY: 500 })
      await delay(120)
      assert.equal(await cdp.evaluate("scrollY"), before.scrollY, viewport.label)
      await cdp.evaluate(`(() => {
        const dialog = document.querySelector('[data-testid="hour-timeline"][role="dialog"]')
        const navigator = dialog.querySelector("input.chart-navigator")
        navigator.focus()
        navigator.dispatchEvent(new KeyboardEvent("keydown", { bubbles: true, cancelable: true, key: "Tab" }))
      })()`)
      assert.equal(await cdp.evaluate(`document.activeElement === document.querySelector('[data-testid="hour-timeline"][role="dialog"] .chart-series-labels .help-dot')`), true, viewport.label)
      await cdp.evaluate(`(() => {
        const first = document.querySelector('[data-testid="hour-timeline"][role="dialog"] .chart-series-labels .help-dot')
        first.dispatchEvent(new KeyboardEvent("keydown", { bubbles: true, cancelable: true, key: "Tab", shiftKey: true }))
      })()`)
      assert.equal(await cdp.evaluate(`document.activeElement === document.querySelector('[data-testid="hour-timeline"][role="dialog"] input.chart-navigator')`), true, viewport.label)
      await cdp.evaluate(`document.querySelector('[data-testid="hour-timeline"][role="dialog"] .chart-expand').click()`)
      await cdp.waitFor(`document.querySelector('[data-testid="hour-timeline"][role="dialog"]') === null`, `${viewport.label} close action`)
      await cdp.waitFor(`document.documentElement.style.overflow === "visible" && document.body.style.overflow === "auto"`, `${viewport.label} scroll restore`)
      await cdp.waitFor(`document.activeElement === document.querySelector('[data-testid="hour-timeline"] .chart-expand')`, `${viewport.label} close focus return`)
      await settleLayout(cdp)
      assert.equal(await cdp.evaluate("scrollY"), before.scrollY, viewport.label)
      assert.equal(await cdp.evaluate(`getComputedStyle(document.documentElement).overflowAnchor`), "none", viewport.label)

      await cdp.evaluate(`document.querySelector('[data-testid="hour-timeline"] .chart-expand').click()`)
      await cdp.waitFor(`(() => {
        const control = document.querySelector('[data-testid="hour-timeline"][role="dialog"] .chart-expand')
        return control !== null && document.activeElement === control
          && document.documentElement.style.overflow === "hidden" && document.body.style.overflow === "hidden"
      })()`, `${viewport.label} Escape setup`)
      await cdp.evaluate(`window.dispatchEvent(new KeyboardEvent("keydown", { bubbles: true, cancelable: true, key: "Escape" }))`)
      await cdp.waitFor(`document.querySelector('[data-testid="hour-timeline"][role="dialog"]') === null`, `${viewport.label} Escape close`)
      await cdp.waitFor(`document.activeElement === document.querySelector('[data-testid="hour-timeline"] .chart-expand')`, `${viewport.label} Escape focus return`)
      await settleLayout(cdp)
      const restored = await cdp.evaluate(`({ body: document.body.style.overflow, root: document.documentElement.style.overflow, scrollY })`)
      assert.equal(restored.body, before.body, viewport.label)
      assert.equal(restored.root, before.root, viewport.label)
      assert.ok(Math.abs(restored.scrollY - before.scrollY) <= 1, `${viewport.label}: ${JSON.stringify({ before, restored })}`)
      assert.equal(await cdp.evaluate(`getComputedStyle(document.documentElement).overflowAnchor`), "none", viewport.label)
    }
    assert.deepEqual(page.errors, [])
    assert.deepEqual(page.external, [])
  } finally {
    socket?.close()
    await stopBrowser(browser)
    await new Promise((resolve) => server.close(resolve))
    await removeBrowserProfile(profile)
  }
})

test("source-aware snapshot steps retry uncached misses, discover new segments and share all controls", { timeout: 90_000 }, async () => {
  const html = gunzipSync(await readFile(ARTIFACT))
  const authState = { valid: true }
  const page = { errors: [], external: [], responses: [] }
  const first = AT
  const second = AT + 10_012_990
  const third = HOUR + HOUR_US + 20_019_123
  const nextSegment = "7400"
  const observations = [first, first + 500_000, second]
  const neighborRequests = []
  const snapshots = []
  let catalogRequests = 0
  let published = false
  let latest = second
  let held = null
  let holdNext = false
  let holdSnapshotAt = null
  let heldSnapshot = null
  let newestSample = null
  const activity = snapshotRecords().filter((record) => record.record === "layout"
    ? record.layout.logical_name === "pg_stat_activity"
    : record.record === "row" && record.type_id === "1001004" && record.ordinal === "73")
  const atSnapshot = (at, segmentId) => activity.map((record) => {
    if (record.record !== "row") return record
    const values = [...record.values]
    values[0] = String(at)
    values[12] = at === newestSample ? "newest_activity_sample" : at < second ? "first_activity_sample" : "later_activity_sample"
    // Two later samples have identical visible values; both remain navigable.
    values[16] = String(at - 60_000_000)
    values[17] = String(at - 30_000_000)
    values[18] = String(at - 5_000_000)
    values[19] = String(at - 1_000_000)
    return { ...record, segment_id: segmentId, timestamp: String(at), values }
  })
  const timeline = (hour = HOUR) => [
    { record: "hour", from: String(hour), to: String(hour + HOUR_US - 1), available_hours: [String(HOUR), String(HOUR + HOUR_US)] },
    { record: "catalog", from: String(hour), to: String(hour + HOUR_US - 1), source_families: [{ name: "postgresql", configured: true, present: true, metrics_present: true }] },
    ...[SEGMENT, ...(published ? [nextSegment] : [])].map((id) => ({
      record: "finished_segment", id, min_ts: String(id === SEGMENT ? HOUR : third), max_ts: String(id === SEGMENT ? latest : third),
      sections: [
        { logical_name: "pg_stat_activity", physical_name: "pg_stat_activity", type_id: "1001004", implementation: "postgresql", source_family: "postgresql", rows: "3", bytes: "256" },
        { logical_name: "os_process", physical_name: "os_process", type_id: "1100001", implementation: "linux", source_family: "system", rows: "80", bytes: "4096" },
      ],
    })),
    { record: "lane_context", segment_id: SEGMENT, postgresql_interval_seconds: 10, environment: 0 },
    // Deliberately incomplete lanes: neighbors cannot rely on the loaded chart.
    { record: "lane", segment_id: SEGMENT, lane: "pg_waiting", ts: String(hour === HOUR ? first : third), value: 1 },
    { record: "lane", segment_id: SEGMENT, lane: "cpu_busy", ts: String(first + 12_990), value: 20 },
  ]
  const server = createServer((request, response) => {
    const url = new URL(request.url ?? "/", "http://127.0.0.1")
    if (url.pathname === "/") {
      response.writeHead(200, { "Content-Type": "text/html; charset=utf-8" })
      response.end(html)
      return
    }
    if (url.pathname === "/auth/session") return answerSession(request, response, authState)
    if (url.pathname.startsWith("/api/") && !browserIsAuthenticated(request, authState)) return unauthorized(response)
    if (url.pathname === "/api/heatmap") return answerHeatmap(url, response)
    if (url.pathname === "/api/catalog") return ndjson(response, [])
    if (url.pathname === "/api/instance-label") return answerInstanceLabel(response)
    if (url.pathname === "/api/hour") {
      if (url.searchParams.has("section")) return ndjson(response, [])
      if (url.searchParams.get("part") === "base") catalogRequests += 1
      return ndjson(response, timeline(Number(url.searchParams.get("from") ?? HOUR)))
    }
    if (url.pathname === "/api/snapshot/neighbor") {
      neighborRequests.push(url.search)
      assert.deepEqual(url.searchParams.getAll("section"), ["pg_stat_activity"])
      assert.equal(url.searchParams.has("from"), false)
      assert.equal(url.searchParams.has("to"), false)
      const at = Number(url.searchParams.get("at"))
      const next = url.searchParams.get("direction") === "next"
      const candidates = observations.filter((ts) => next ? ts - at >= 1_000_000 : at - ts >= 1_000_000)
      const chosen = candidates.length === 0 ? null : next ? Math.min(...candidates) : Math.max(...candidates)
      const records = [{ record: "snapshot_neighbor", at: chosen === null ? null : String(chosen), segment_id: chosen === null ? null : chosen === third ? nextSegment : SEGMENT }]
      const answer = () => {
        // Intentionally cacheable to prove the client retries the identical URL.
        response.setHeader("Cache-Control", "private,max-age=3600")
        ndjson(response, records)
      }
      if (holdNext) { holdNext = false; held = answer; return }
      answer()
      return
    }
    if (/^\/api\/segments\/\d+\/snapshot$/.test(url.pathname)) {
      const at = Number(url.searchParams.get("at"))
      const segmentId = url.pathname.split("/")[3]
      snapshots.push({ at, segmentId })
      if (url.searchParams.getAll("section").includes("os_process")) return ndjson(response, snapshotRecordsAt(at))
      const chosen = Math.max(...observations.filter((ts) => ts <= at))
      if (at === holdSnapshotAt) {
        holdSnapshotAt = null
        heldSnapshot = () => ndjson(response, atSnapshot(chosen, segmentId))
        return
      }
      return ndjson(response, atSnapshot(chosen, segmentId))
    }
    response.writeHead(404)
    response.end()
  })
  await new Promise((resolve, reject) => { server.once("error", reject); server.listen(0, "127.0.0.1", resolve) })
  const address = server.address()
  if (address === null || typeof address === "string") throw new Error("neighbor browser server has no TCP address")
  const origin = `http://127.0.0.1:${address.port}`
  const profile = await mkdtemp(join(tmpdir(), "b-"))
  const browser = launchBrowser(profile)
  let socket
  try {
    const debugPort = await browserDebugPort(profile, browser)
    socket = await pageSocket(debugPort)
    const cdp = cdpSession(socket)
    trackPage(socket, origin, page)
    await enablePage(cdp)
    await cdp.send("Emulation.setDeviceMetricsOverride", { deviceScaleFactor: 1, height: 900, mobile: false, width: 800 })
    await cdp.send("Network.setCookie", { name: "kronika_session", url: origin, value: SESSION_COOKIE.slice(SESSION_COOKIE.indexOf("=") + 1) })
    const waitAt = async (at) => {
      await cdp.waitFor(`new URL(location.href).searchParams.get("at") === "${at}" && document.querySelector('[data-testid="cursor-behind"]') === null`, `settled cursor ${at}`, 15_000)
    }
    const globalStep = async (key) => cdp.evaluate(`window.dispatchEvent(new KeyboardEvent('keydown', { bubbles: true, cancelable: true, key: ${JSON.stringify(key)} }))`)
    await cdp.send("Page.navigate", { url: `${origin}/?at=${first}&view=pg.activity` })
    await cdp.waitFor(`document.querySelector('[data-testid="pg-activity-table"]')?.textContent.includes("first_activity_sample")`, "initial Activity", 15_000)
    await waitAt(first)
    await globalStep("ArrowRight")
    await waitAt(second)
    assert.equal(await cdp.evaluate(`document.querySelector('[data-testid="pg-activity-table"]')?.textContent.includes("later_activity_sample")`), true)
    assert.equal(neighborRequests.length, 1)
    assert.equal(snapshots.some(({ at }) => at === first + 12_990 || at === first + 500_000), false)

    await globalStep("ArrowRight")
    await waitForRequests(() => neighborRequests.length === 2)
    await cdp.waitFor(`document.querySelectorAll('.cursor-row-step:disabled').length === 0`, "retry remains enabled")
    await waitAt(second)
    observations.push(third)
    published = true
    await cdp.evaluate(`document.querySelectorAll('.cursor-row-step')[1].click()`)
    await waitAt(third)
    await cdp.waitFor(`document.querySelector('[data-testid="hour-timeline"]') !== null`, "next hour lanes", 15_000)
    assert.equal(neighborRequests[1], neighborRequests[2], "same URL is fetched again after the earlier null")
    assert.equal(catalogRequests, 2, "new segment is discovered before selecting it")
    assert.deepEqual(snapshots.at(-1), { at: third, segmentId: nextSegment })
    assert.equal(await cdp.evaluate(`document.querySelector('[data-testid="pg-activity-table"]')?.textContent.includes("later_activity_sample")`), true)

    await cdp.evaluate(`document.querySelector('[data-testid="hour-timeline"] input.chart-navigator').focus()`)
    await cdp.send("Input.dispatchKeyEvent", { code: "ArrowLeft", key: "ArrowLeft", type: "keyDown", windowsVirtualKeyCode: 37 })
    await cdp.send("Input.dispatchKeyEvent", { code: "ArrowLeft", key: "ArrowLeft", type: "keyUp", windowsVirtualKeyCode: 37 })
    await waitAt(second)
    assert.equal(new URLSearchParams(neighborRequests.at(-1)).get("direction"), "previous")

    // Changing screens aborts a delayed response before it can move the URL.
    await cdp.evaluate(`document.activeElement?.blur()`)
    holdNext = true
    await globalStep("ArrowRight")
    await waitForRequests(() => held !== null)
    await cdp.evaluate(`document.querySelector('[data-testid="process-tab"]').click()`)
    await cdp.waitFor(`new URL(location.href).searchParams.get("view") === null`, "screen switch")
    held()
    held = null
    await cdp.waitFor(`document.querySelector('[data-testid="cursor-behind"]') === null`, "new screen settles", 15_000)
    assert.equal(await cdp.evaluate(`new URL(location.href).searchParams.get("at")`), String(second))
    // A provisional miss must not turn off follow-latest. A successful step
    // does, so a later hour refresh preserves a manually selected observation.
    observations.splice(observations.indexOf(third), 1)
    published = false
    await cdp.send("Page.navigate", { url: `${origin}/?view=pg.activity` })
    await waitAt(second)
    const beforeMiss = neighborRequests.length
    await globalStep("ArrowRight")
    await waitForRequests(() => neighborRequests.length === beforeMiss + 1)
    await cdp.waitFor(`document.querySelectorAll('.cursor-row-step:disabled').length === 0`, "miss settled")
    latest = second + 10_000_000
    observations.push(latest)
    await cdp.evaluate(`document.querySelector('[data-testid="refresh-action"]').click()`)
    await waitAt(latest)
    await globalStep("ArrowLeft")
    await waitAt(second)
    latest += 10_000_000
    observations.push(latest)
    const catalogsBeforeManualRefresh = catalogRequests
    await cdp.evaluate(`document.querySelector('[data-testid="refresh-action"]').click()`)
    await waitForRequests(() => catalogRequests > catalogsBeforeManualRefresh)
    await cdp.waitFor(`document.querySelector('[data-testid="refresh-action"]')?.disabled === false && document.querySelector('[data-testid="cursor-behind"]') === null`, "manual cursor refresh settled")
    await waitAt(second)
    // A committed step may be followed immediately while its rows are pending.
    // The newer generation must win even if the older response arrives last.
    holdSnapshotAt = second + 10_000_000
    newestSample = latest
    await globalStep("ArrowRight")
    await waitForRequests(() => heldSnapshot !== null)
    await cdp.waitFor(`new URL(location.href).searchParams.get("at") === "${second + 10_000_000}" && document.querySelector('[data-testid="cursor-behind"]') !== null`, "the intermediate snapshot remains pending")
    await globalStep("ArrowRight")
    await waitAt(latest)
    await cdp.waitFor(`document.querySelector('[data-testid="pg-activity-table"]')?.textContent.includes("newest_activity_sample")`, "the newest snapshot replaces pending rows")
    heldSnapshot()
    heldSnapshot = null
    await settleLayout(cdp)
    await waitAt(latest)
    assert.equal(await cdp.evaluate(`document.querySelector('[data-testid="pg-activity-table"]')?.textContent.includes("newest_activity_sample")`), true)
    assert.deepEqual(page.errors, [])
    assert.deepEqual(page.external, [])
  } finally {
    held?.()
    heldSnapshot?.()
    socket?.close()
    await stopBrowser(browser)
    await new Promise((resolve) => server.close(resolve))
    await removeBrowserProfile(profile)
  }
})
