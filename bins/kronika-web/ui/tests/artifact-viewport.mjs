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
  trackPage,
  unauthorized,
  waitForRequests,
} from "./artifact-browser.mjs"
import { settleLayout } from "./artifact-geometry.mjs"
import {
  activityHistoryRecords,
  answerHeatmap,
  answerSnapshotNeighbor,
  cgroupSnapshotRecords,
  relationRecords,
  snapshotRecords,
  systemSnapshotRecords,
  timelineRecords,
} from "./artifact-records.mjs"
import { processSummaryRecords } from "./artifact-system-records.mjs"

test.skip("legacy chart visibility preference is replaced by the permanent preview", { timeout: 90_000 }, async () => {
  const html = gunzipSync(await readFile(ARTIFACT))
  const authState = { valid: true }
  const requests = []
  let summaryMode = "initial"
  const heldSummaries = []
  const heldCgroups = []
  const servedActivityHistory = []
  let holdCgroups = false
  const historyRequests = (section) => requests.filter(({ path, query }) => path === "/api/hour" && new URLSearchParams(query).get("section") === section)
  const snapshotRequests = (section) => requests.filter(({ path, query }) => path === `/api/segments/${SEGMENT}/snapshot` && new URLSearchParams(query).getAll("section").includes(section))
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
    if (url.pathname === "/api/snapshot/neighbor") return answerSnapshotNeighbor(url, response)
    if (url.pathname === "/api/heatmap") return answerHeatmap(url, response)
    if (url.pathname === "/api/catalog") return ndjson(response, [])
    if (url.pathname === "/api/hour") {
      const hour = Number(url.searchParams.get("from") ?? HOUR)
      const section = url.searchParams.get("section")
      if (section === "os_process_summary") {
        if (summaryMode === "hold") {
          heldSummaries.push(response)
          return
        }
        if (summaryMode === "fail") {
          response.writeHead(200, { "Content-Type": "application/x-ndjson; charset=utf-8" })
          response.end("{")
          return
        }
        if (summaryMode === "empty") return ndjson(response, [])
        return ndjson(response, processSummaryRecords(hour, summaryMode === "initial" ? 719 : 2, summaryMode === "initial" ? 719 : 721))
      }
      if (section === "pg_stat_activity") {
        const records = activityHistoryRecords(url)
        servedActivityHistory.push(records)
        return ndjson(response, records)
      }
      return ndjson(response, section === null ? timelineRecords(hour, true) : [])
    }
    if (url.pathname === `/api/segments/${SEGMENT}/snapshot`) {
      const sections = url.searchParams.getAll("section")
      if (sections.length === 1 && ["os_cgroup_cpu", "os_cgroup_memory", "os_cgroup_io"].includes(sections[0])) {
        if (holdCgroups) {
          heldCgroups.push({ response, url })
          return
        }
        return ndjson(response, cgroupSnapshotRecords(url))
      }
      if (sections.includes("pg_stat_user_tables") || sections.includes("pg_stat_user_indexes")) return ndjson(response, relationRecords(url, "single"))
      if (sections.includes("os_cpu")) return ndjson(response, systemSnapshotRecords(true, Number(url.searchParams.get("at") ?? AT)))
      if (sections.includes("pg_stat_activity")) return ndjson(response, snapshotRecords())
      return ndjson(response, [])
    }
    response.writeHead(404)
    response.end()
  })
  await new Promise((resolve, reject) => {
    server.once("error", reject)
    server.listen(0, "127.0.0.1", resolve)
  })
  const address = server.address()
  if (address === null || typeof address === "string") throw new Error("chart browser server has no TCP address")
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
    await cdp.send("Page.navigate", { url: `${origin}/?at=${AT}&view=processes&lens=generic` })
    await cdp.waitFor(`document.querySelector('.process-summary > div:first-child strong')?.textContent === "719"`, "719 process-summary rows", 15_000)
    await cdp.waitFor(`document.querySelector('[data-testid="hour-timeline"] .uplot-host canvas') !== null`, "the Process timeline")
    await settleLayout(cdp)
    const shownProcessHeight = await cdp.evaluate(`document.querySelector('.process-table .entity-scroll').getBoundingClientRect().height`)
    await cdp.evaluate(`document.querySelector('[data-testid="charts-toggle"]').click()`)
    await cdp.waitFor(`document.querySelector('.charts-hidden') !== null && document.querySelector('.uplot-figure, .series-chart, .timeline-shell, .timeline-empty') === null`, "all Process charts hidden")
    await settleLayout(cdp)
    const hiddenProcessHeight = await cdp.evaluate(`document.querySelector('.process-table .entity-scroll').getBoundingClientRect().height`)
    assert.ok(hiddenProcessHeight > shownProcessHeight, JSON.stringify({ hiddenProcessHeight, shownProcessHeight }))
    assert.equal(await cdp.evaluate(`document.querySelector('[data-testid="charts-toggle"]').getAttribute("aria-label")`), "Show charts")
    assert.equal(await cdp.evaluate(`document.querySelector('[data-testid="charts-toggle"]').getAttribute("aria-pressed")`), "false")
    await cdp.evaluate(`document.querySelector('[data-testid="charts-toggle"]').click()`)
    await cdp.waitFor(`document.querySelector('[data-testid="hour-timeline"] .uplot-host canvas') !== null`, "the restored Process timeline")

    await cdp.send("Emulation.setDeviceMetricsOverride", { deviceScaleFactor: 1, height: 768, mobile: false, width: 1366 })
    await cdp.waitFor(`document.querySelectorAll('[data-testid="process-table"] .entity-row').length > 10`, "the full-height process table")
    await cdp.waitFor(`[...document.querySelectorAll('[data-testid="process-table"] .entity-row')].some((row) => row.textContent.includes("2686712"))`, "the captured-user process row")
    await cdp.evaluate(`(() => {
      const input = document.querySelector('[data-testid="table-filter"]')
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(input, 'cpu_cores>0.1 AND rss>2MiB')
      input.dispatchEvent(new InputEvent('input', { bubbles: true, inputType: 'insertFromPaste' }))
      input.form.requestSubmit()
    })()`)
    await cdp.waitFor(`new URL(location.href).searchParams.get("find") === "cpu_cores>0.1 AND rss>2MiB"`, "natural quantitative Processes search")
    await waitForRequests(() => requests.some(({ query }) => new URLSearchParams(query).get("search") === "cpu_cores>0.1 AND rss>2MiB"))
    assert.deepEqual(await cdp.evaluate(`[...document.querySelectorAll('[data-testid="search-chips"] strong')].map((node) => node.textContent)`), ["CPU cores", "RSS"])
    await cdp.evaluate(`document.querySelector('[aria-label="Clear the filter"]').click()`)
    await cdp.waitFor(`new URL(location.href).searchParams.get("find") === null`, "clear quantitative Processes search")
    await cdp.waitFor(`[...document.querySelectorAll('[data-testid="process-table"] .entity-row')].some((row) => row.textContent.includes("2686712"))`, "captured-user row after quantitative search")
    const processJoinGap = await cdp.evaluate(`(() => {
      const timeline = document.querySelector('.timeline-shell').getBoundingClientRect()
      const controls = document.querySelector('.process-workspace .ga-act').getBoundingClientRect()
      return controls.top - timeline.bottom
    })()`)
    assert.ok(processJoinGap >= 7 && processJoinGap <= 9, `Process major-region gap ${processJoinGap}px`)
    const capturedUsers = await cdp.evaluate(`(() => {
      const table = document.querySelector('[data-testid="process-table"]')
      const headers = [...table.querySelectorAll('[role="columnheader"]')].map((cell) => cell.querySelector('.entity-sort span')?.textContent.trim() ?? '')
      const selected = [...table.querySelectorAll('.entity-row')].find((row) => row.textContent.includes('2686712'))
      return Object.fromEntries([...selected.querySelectorAll('[role="cell"]')].map((cell, index) => [headers[index], cell.textContent.trim()]))
    })()`)
    assert.equal(capturedUsers.User, "postgres (26)")
    assert.equal(capturedUsers["Effective user"], "postgres-worker (27)")
    await cdp.evaluate(`([...document.querySelectorAll('[data-testid="process-table"] .entity-row')].find((row) => row.textContent.includes("2686712"))).querySelector('[data-testid="process-user-filter-user"]').click()`)
    await cdp.waitFor(`new URL(location.href).searchParams.get("find") === "user:postgres"`, "resolved real user opens canonical name search")
    assert.equal(await cdp.evaluate(`document.querySelector('[data-testid="process-dock"]') === null`), true)
    await cdp.evaluate(`document.querySelector('[aria-label="Clear the filter"]').click()`)
    await delay(400)
    await cdp.waitFor(`new URL(location.href).searchParams.get("find") === null && [...document.querySelectorAll('[data-testid="process-table"] .entity-row')].some((row) => row.textContent.includes("2686712"))`, "process rows restored after real-user search")
    await cdp.evaluate(`([...document.querySelectorAll('[data-testid="process-table"] .entity-row')].find((row) => row.textContent.includes("2686712"))).querySelector('[data-testid="process-user-filter-effective_user"]').click()`)
    await cdp.waitFor(`new URL(location.href).searchParams.get("find") === "effective_user:postgres-worker"`, "resolved effective user opens canonical name search")
    await cdp.send("Page.navigate", { url: `${origin}/?at=${AT}&view=processes&lens=generic` })
    await cdp.waitFor(`[...document.querySelectorAll('[data-testid="process-table"] .entity-row')].some((row) => row.textContent.includes("2686712"))`, "ordinary process rows restored after user search")
    await cdp.evaluate(`([...document.querySelectorAll('[data-testid="process-table"] .entity-row')].find((row) => row.textContent.includes("2686712"))).click()`)
    await cdp.waitFor(`document.querySelector('[data-testid="pg-linked-dock"] [data-testid="pg-exact-query"]')?.textContent.includes("select activity_for_2686712") === true`, "the PID-first linked Activity query")
    await cdp.evaluate(`document.querySelector('[data-testid="lens-cpu"]').click()`)
    await cdp.waitFor(`document.querySelector('[data-testid="process-history-metric-majflt"]') !== null`, "Major page faults history")
    const cpuDetail = await cdp.evaluate(`(() => ({
      labels: [...document.querySelectorAll('[data-testid="pg-linked-dock"] > dl:first-of-type dt')].map((node) => node.textContent),
      schedulerChips: ["nice", "prio", "rtprio"].filter((field) => document.querySelector('[data-testid="process-history-metric-' + field + '"]') !== null),
      snapshot: document.querySelector('[data-testid="pg-linked-dock"]')?.textContent ?? "",
    }))()`)
    assert.equal(cpuDetail.schedulerChips.length, 0)
    for (const label of ["Nice", "Priority", "RT priority"]) assert.ok(cpuDetail.labels.some((value) => value.startsWith(label)), JSON.stringify(cpuDetail.labels))
    assert.equal(cpuDetail.labels.filter((value) => value === "User?").length, 1, JSON.stringify(cpuDetail.labels))
    assert.equal(cpuDetail.labels.filter((value) => value === "Effective user?").length, 1, JSON.stringify(cpuDetail.labels))
    assert.match(cpuDetail.snapshot, /postgres \(26\)/)
    assert.match(cpuDetail.snapshot, /postgres-worker \(27\)/)
    assert.doesNotMatch(cpuDetail.snapshot, /\b\d{2}[./]\d{2}[./]2026\b/)
    for (const lens of ["cpu", "memory", "disk", "generic"]) {
      await cdp.evaluate(`document.querySelector('[data-testid="lens-${lens}"]').click()`)
      await settleLayout(cdp)
      await cdp.waitFor(`document.querySelector('[data-testid="table-paging"]') === null`, `${lens} process page settled`)
      const geometry = await cdp.evaluate(`(() => {
        const box = (node) => { const value = node.getBoundingClientRect(); return { bottom: value.bottom, top: value.top } }
        const main = document.querySelector('.process-main')
        const table = document.querySelector('[data-testid="process-table"]')
        const scroll = table.querySelector('.entity-scroll')
        const dock = document.querySelector('[data-testid="pg-linked-dock"]')
        return { dock: box(dock), dockClient: dock.clientHeight, dockScroll: dock.scrollHeight, main: box(main), scrollClient: scroll.clientHeight, scrollScroll: scroll.scrollHeight, table: box(table), viewport: innerHeight }
      })()`)
      assert.ok(geometry.viewport - geometry.main.bottom >= 0 && geometry.viewport - geometry.main.bottom <= 21, `${lens} remaining row: ${JSON.stringify(geometry)}`)
      assert.ok(Math.abs(geometry.table.top - geometry.main.top) <= 1 && Math.abs(geometry.table.bottom - geometry.main.bottom) <= 1, `${lens} table row: ${JSON.stringify(geometry)}`)
      assert.ok(Math.abs(geometry.dock.top - geometry.main.top) <= 1 && Math.abs(geometry.dock.bottom - geometry.main.bottom) <= 1, `${lens} dock row: ${JSON.stringify(geometry)}`)
      assert.ok(geometry.scrollScroll > geometry.scrollClient, `${lens} independent table scroll: ${JSON.stringify(geometry)}`)
    }
    await cdp.send("Emulation.setDeviceMetricsOverride", { deviceScaleFactor: 1, height: 800, mobile: false, width: 800 })
    await settleLayout(cdp)
    const narrowProcess = await cdp.evaluate(`(() => {
      const dock = document.querySelector('[data-testid="pg-linked-dock"]').getBoundingClientRect()
      const main = document.querySelector('.process-main').getBoundingClientRect()
      return { dockBottom: dock.bottom, dockTop: dock.top, mainBottom: main.bottom, viewport: innerHeight }
    })()`)
    assert.ok(narrowProcess.dockTop >= 0 && narrowProcess.dockBottom <= narrowProcess.viewport && narrowProcess.viewport - narrowProcess.mainBottom <= 21, JSON.stringify(narrowProcess))
    await cdp.send("Emulation.setDeviceMetricsOverride", { deviceScaleFactor: 1, height: 768, mobile: false, width: 1024 })

    summaryMode = "fail"
    await cdp.evaluate(`([...document.querySelectorAll('.source-tabs button')].find((button) => button.textContent.trim() === 'Host')).click()`)
    await cdp.waitFor(`document.querySelector('.system-main') !== null`, "Host before same-hour summary remount")
    const hostJoinGap = await cdp.evaluate(`(() => {
      const timeline = document.querySelector('.timeline-shell').getBoundingClientRect()
      const primary = document.querySelector('.workspace .section-bar, .workspace > .system-main').getBoundingClientRect()
      return primary.top - timeline.bottom
    })()`)
    assert.ok(hostJoinGap <= 1, `Host major-region gap ${hostJoinGap}px`)
    // Each container row discloses its own cgroup table; opening a row is idempotent.
    const containerRows = [["os_cgroup_cpu", "cgroup_cpu"], ["os_cgroup_memory", "cgroup_memory"], ["os_cgroup_io", "cgroup_io"]]
    const openContainerRow = (row) => cdp.evaluate(`(() => { const toggle = document.querySelector('[data-testid="use-toggle-${row}"]'); if (toggle && toggle.getAttribute("aria-expanded") !== "true") toggle.click() })()`)
    await cdp.waitFor(`document.querySelector('[data-testid="use-toggle-cgroup_cpu"]') !== null`, "the container rows", 15_000)
    for (const [panel, row] of containerRows) {
      await openContainerRow(row)
      await cdp.waitFor(`document.querySelector('[data-testid="system-${panel}"] .entity-row') !== null`, `the ${panel} panel`, 15_000)
    }
    await cdp.waitFor(`document.querySelector('[data-testid="use-toggle-cpu"]') !== null`, "the cpu ledger row", 15_000)
    await cdp.evaluate(`(() => { const toggle = document.querySelector('[data-testid="use-toggle-cpu"]'); if (toggle && toggle.getAttribute("aria-expanded") !== "true") toggle.click() })()`)
    await cdp.waitFor(`document.querySelector('[data-testid="system-metric-cpu_used_cores"]') !== null`, "the CPU metrics", 15_000)
    const systemHistoryBefore = historyRequests("os_cpu").length
    await cdp.evaluate(`document.querySelector('[data-testid="system-metric-cpu_used_cores"]').click()`)
    await waitForRequests(() => historyRequests("os_cpu").length > systemHistoryBefore)
    assert.ok(historyRequests("os_cpu").length > systemHistoryBefore)
    const systemSnapshots = requests.filter(({ path }) => path === `/api/segments/${SEGMENT}/snapshot`).map(({ query }) => new URLSearchParams(query))
    const primarySystem = systemSnapshots.find((query) => query.getAll("section").includes("os_cgroup_context"))
    assert.notEqual(primarySystem, undefined)
    assert.deepEqual(primarySystem.getAll("section").filter((section) => section.startsWith("os_cgroup_") && section !== "os_cgroup_context"), [])
    const expectedCgroups = {
      os_cgroup_cpu: null,
      os_cgroup_memory: null,
      os_cgroup_io: null,
    }
    for (const [section, path] of Object.entries(expectedCgroups)) {
      const matches = systemSnapshots.filter((query) => query.getAll("section").includes(section))
      assert.ok(matches.length >= 1, section)
      for (const query of matches) {
        assert.deepEqual(query.getAll("section"), [section])
        assert.equal(query.get("where.cgroup_path"), path)
        assert.equal(query.get("where.scope"), null)
      }
    }
    await cdp.waitFor(`document.querySelector('[data-testid="use-toggle-cgroup_cpu"]') !== null`, "the container rows", 15_000)
    for (const [, row] of containerRows) await openContainerRow(row)
    holdCgroups = true
    await cdp.evaluate(`window.dispatchEvent(new KeyboardEvent("keydown", { bubbles: true, cancelable: true, key: "ArrowLeft" }))`)
    await cdp.waitFor(`new URL(location.href).searchParams.get("at") === "${BEFORE_AT}"`, "the changed System cursor")
    // Loading is not absence: the panels may hold their frames with the loading
    // line, but no prior rows are visible while the new key loads.
    await cdp.waitFor(`["os_cgroup_cpu", "os_cgroup_memory", "os_cgroup_io"].every((section) => {
      const panel = document.querySelector('[data-testid="system-' + section + '"]')
      return panel === null || (panel.querySelectorAll(".entity-row").length === 0 && panel.textContent.includes("Loading rows"))
    })`, "prior cgroup rows cleared while the new key loads")
    await waitForRequests(() => heldCgroups.length === 3)
    const replacementPaths = {
      os_cgroup_cpu: null,
      os_cgroup_memory: null,
      os_cgroup_io: null,
    }
    assert.deepEqual(Object.fromEntries(heldCgroups.map(({ url }) => [url.searchParams.get("section"), url.searchParams.get("where.cgroup_path")])), replacementPaths)
    assert.equal(heldCgroups.every(({ url }) => url.searchParams.get("at") === String(BEFORE_AT) && url.searchParams.get("where.scope") === null), true)
    holdCgroups = false
    for (const held of heldCgroups.splice(0)) if (!held.response.destroyed) ndjson(held.response, cgroupSnapshotRecords(held.url))
    for (const [panel, row] of containerRows) {
      await openContainerRow(row)
      await cdp.waitFor(`document.querySelector('[data-testid="system-${panel}"] .entity-row') !== null`, "the replacement collector cgroup rows", 15_000)
    }
    holdCgroups = true
    await cdp.evaluate(`window.dispatchEvent(new KeyboardEvent("keydown", { bubbles: true, cancelable: true, key: "ArrowRight" }))`)
    await cdp.waitFor(`new URL(location.href).searchParams.get("at") === "${AT}"`, "the failed System cursor")
    await cdp.waitFor(`["os_cgroup_cpu", "os_cgroup_memory", "os_cgroup_io"].every((section) => {
      const panel = document.querySelector('[data-testid="system-' + section + '"]')
      return panel === null || (panel.querySelectorAll(".entity-row").length === 0 && panel.textContent.includes("Loading rows"))
    })`, "prior cgroup rows cleared before a failed exact load")
    await waitForRequests(() => heldCgroups.length === 3)
    holdCgroups = false
    for (const held of heldCgroups.splice(0)) {
      if (held.response.destroyed) continue
      held.response.writeHead(200, { "Content-Type": "application/x-ndjson; charset=utf-8" })
      held.response.end("{")
    }
    await cdp.waitFor(`document.querySelector('[data-testid="cursor-behind"]') === null`, "the cursor caught up after exact-load failures", 15_000)
    for (const [panel, row] of containerRows) {
      await openContainerRow(row)
      await cdp.waitFor(`document.querySelector('[data-testid="system-${panel}"]') === null`, `no stale ${panel} rows after exact-load failures`, 15_000)
    }
    await cdp.evaluate(`document.querySelector('[data-testid="process-tab"]').click()`)
    await cdp.waitFor(`document.querySelector('[data-testid="process-summary-status"]')?.textContent === "Could not load process totals" && document.querySelector('.process-summary > div:first-child strong')?.textContent === "719"`, "same-hour error with retained totals", 15_000)

    summaryMode = "hold"
    await cdp.evaluate(`([...document.querySelectorAll('.source-tabs button')].find((button) => button.textContent.trim() === 'Host')).click()`)
    await cdp.waitFor(`document.querySelector('.system-main') !== null`, "System before held same-hour summary remount")
    await cdp.evaluate(`document.querySelector('[data-testid="process-tab"]').click()`)
    await waitForRequests(() => heldSummaries.length !== 0)
    await cdp.waitFor(`document.querySelector('[data-testid="process-summary-status"]')?.textContent === "Loading process totals…" && document.querySelector('.process-summary > div:first-child strong')?.textContent === "719"`, "same-hour loading with retained totals", 15_000)
    const sameHourSummaries = heldSummaries.splice(0)
    for (const held of sameHourSummaries) if (!held.destroyed) ndjson(held, processSummaryRecords(HOUR, 2, 720))
    await cdp.waitFor(`document.querySelector('.process-summary > div:first-child strong')?.textContent === "720" && document.querySelector('[data-testid="process-summary-status"]') === null`, "same-hour replacement totals", 15_000)

    summaryMode = "hold"
    await cdp.evaluate(`document.querySelector('[data-testid="hour-next"]').click()`)
    await waitForRequests(() => heldSummaries.length !== 0)
    await cdp.waitFor(`document.querySelector('[data-testid="process-summary-status"]')?.textContent === "Loading process totals…" && document.querySelector('.process-summary > div:first-child strong')?.textContent === "—"`, "cleared totals during a cross-hour load", 15_000)
    summaryMode = "good"
    await cdp.evaluate(`document.querySelector('[data-testid="hour-previous"]').click()`)
    await cdp.waitFor(`document.querySelector('.process-summary > div:first-child strong')?.textContent === "721" && document.querySelector('[data-testid="process-summary-status"]') === null`, "replacement totals after the aborted request", 15_000)
    for (const held of heldSummaries) if (!held.destroyed) ndjson(held, processSummaryRecords(HOUR + HOUR_US, 2, 999))
    await delay(100)
    assert.equal(await cdp.evaluate(`document.querySelector('.process-summary > div:first-child strong')?.textContent`), "721")

    summaryMode = "fail"
    await cdp.evaluate(`document.querySelector('[data-testid="hour-next"]').click()`)
    await cdp.waitFor(`document.querySelector('[data-testid="process-summary-status"]')?.textContent === "Could not load process totals" && document.querySelector('.process-summary > div:first-child strong')?.textContent === "—"`, "cross-hour summary request failure without prior totals", 15_000)
    summaryMode = "empty"
    await cdp.evaluate(`document.querySelector('[data-testid="hour-previous"]').click()`)
    await cdp.waitFor(`document.querySelector('[data-testid="process-summary-status"]')?.textContent === "No data in the selected hour" && document.querySelector('.process-summary > div:first-child strong')?.textContent === "—"`, "successful empty process totals", 15_000)

    await cdp.send("Page.navigate", { url: `${origin}/?at=${AT}&view=pg.activity` })
    await cdp.waitFor(`document.querySelector('[data-testid="pg-activity-table"] .entity-row') !== null`, "the activity table", 15_000)
    await settleLayout(cdp)
    const activityDuration = await cdp.evaluate(`(() => {
      const table = document.querySelector('[data-testid="pg-activity-table"]')
      const headers = [...table.querySelectorAll('[role="columnheader"]')].map((cell) => cell.textContent.trim())
      const index = headers.findIndex((label) => label.includes("Query time"))
      return index < 0 ? null : table.querySelector('.entity-row').querySelectorAll('[role="cell"]')[index]?.textContent.trim() ?? null
    })()`)
    assert.match(activityDuration, /\d/)
    const activityHistoryBefore = historyRequests("pg_stat_activity").length
    await cdp.evaluate(`(() => {
      const row = document.querySelector('[data-testid="pg-activity-table"] .entity-row')
      row.focus()
      row.dispatchEvent(new KeyboardEvent("keydown", { bubbles: true, cancelable: true, key: "Enter" }))
    })()`)
    await cdp.waitFor(`document.querySelector('[data-testid="pg-detail"]') !== null`, "Activity detail")
    await waitForRequests(() => historyRequests("pg_stat_activity").length > activityHistoryBefore)
    await cdp.waitFor(`document.querySelector('[data-testid="pg-detail"] .pg-metric-history .uplot-host canvas') !== null`, "numeric Activity history", 15_000)
    const activityHistory = historyRequests("pg_stat_activity")
    const visibleActivityHistoryCount = activityHistory.length
    const activityQuery = new URLSearchParams(activityHistory.at(-1).query)
    assert.equal(activityQuery.get("from"), String(HOUR))
    assert.equal(activityQuery.get("to"), String(HOUR + HOUR_US - 1))
    assert.equal(activityQuery.get("section"), "pg_stat_activity")
    assert.deepEqual(activityQuery.getAll("field"), ["pid", "state", "query_start"])
    assert.deepEqual([...activityQuery.keys()].filter((name) => name.startsWith("where.")), ["where.pid"])
    assert.equal(activityQuery.get("where.pid"), "4242")
    assert.equal(activityQuery.has("type_id"), false)
    const servedActivity = servedActivityHistory.at(-1)
    const servedLayout = servedActivity.find(({ record }) => record === "layout")
    assert.deepEqual(servedLayout.layout.columns.map(({ name }) => name), ["pid", "state", "query_start"])
    assert.equal(servedActivity.filter(({ record }) => record === "row").every(({ values }) => values.length === 3), true)
    const activitySample = await cdp.evaluate(`document.querySelector('[data-testid="pg-detail"] .chart-navigator').getAttribute("aria-valuetext")`)
    assert.match(activitySample, /Query time.*\d/)
    assert.doesNotMatch(activitySample, /—/)

    await cdp.evaluate(`document.querySelector('[data-testid="pg-detail"] .chart-expand').click()`)
    await cdp.waitFor(`document.querySelector('[data-testid="pg-detail"] [role="dialog"]') !== null`, "the expanded Activity chart")
    await cdp.evaluate(`window.dispatchEvent(new KeyboardEvent("keydown", { bubbles: true, cancelable: true, key: "Escape" }))`)
    await cdp.waitFor(`document.querySelector('[role="dialog"]') === null`, "the Activity chart collapse")
    assert.equal(await cdp.evaluate(`document.querySelector('[data-testid="pg-detail"]') !== null`), true)

    await cdp.evaluate(`document.querySelector('[data-testid="help-trigger"]').click()`)
    await cdp.waitFor(`document.querySelector('[data-testid="help-panel"]') !== null`, "Help over Activity detail")
    await cdp.evaluate(`window.dispatchEvent(new KeyboardEvent("keydown", { bubbles: true, cancelable: true, key: "Escape" }))`)
    await cdp.waitFor(`document.querySelector('[data-testid="help-panel"]') === null`, "Help close over Activity detail")
    assert.equal(await cdp.evaluate(`document.querySelector('[data-testid="pg-detail"]') !== null`), true)

    await cdp.evaluate(`document.querySelector('[data-testid="hour-picker-trigger"]').click()`)
    await cdp.waitFor(`document.querySelector('[data-testid="hour-popover"]') !== null`, "hour picker over Activity detail")
    await cdp.evaluate(`window.dispatchEvent(new KeyboardEvent("keydown", { bubbles: true, cancelable: true, key: "Escape" }))`)
    await cdp.waitFor(`document.querySelector('[data-testid="hour-popover"]') === null`, "hour picker close over Activity detail")
    assert.equal(await cdp.evaluate(`document.querySelector('[data-testid="pg-detail"]') !== null`), true)

    await cdp.evaluate(`window.dispatchEvent(new KeyboardEvent("keydown", { bubbles: true, cancelable: true, key: "Escape" }))`)
    await cdp.waitFor(`document.querySelector('[data-testid="pg-detail"]') === null && document.activeElement === document.querySelector('[data-testid="pg-activity-table"] .entity-row')`, "Activity detail close and row focus restore")
    const shownActivity = await cdp.evaluate(`(() => {
      const bounds = (selector) => document.querySelector(selector).getBoundingClientRect().height
      return {
        layout: bounds('[data-testid="pg-entity-layout"]'),
        main: bounds('.pg-entity-main'),
        scroll: bounds('[data-testid="pg-activity-table"] .entity-scroll'),
        table: bounds('[data-testid="pg-activity-table"]'),
        workspace: bounds('.workspace'),
      }
    })()`)
    const activitySnapshotsBeforeHiddenDetail = snapshotRequests("pg_stat_activity").length
    await cdp.evaluate(`document.querySelector('[data-testid="charts-toggle"]').click()`)
    await cdp.waitFor(`document.querySelector('.charts-hidden') !== null && document.querySelector('.timeline-shell') === null`, "activity charts hidden")
    await settleLayout(cdp)
    const hiddenActivity = await cdp.evaluate(`(() => {
      const bounds = (selector) => document.querySelector(selector).getBoundingClientRect().height
      return {
        layout: bounds('[data-testid="pg-entity-layout"]'),
        main: bounds('.pg-entity-main'),
        scroll: bounds('[data-testid="pg-activity-table"] .entity-scroll'),
        table: bounds('[data-testid="pg-activity-table"]'),
        workspace: bounds('.workspace'),
      }
    })()`)
    assert.ok(hiddenActivity.scroll > shownActivity.scroll + 100, JSON.stringify({ hiddenActivity, shownActivity }))
    await cdp.evaluate(`(() => {
      const row = document.querySelector('[data-testid="pg-activity-table"] .entity-row')
      row.focus()
      row.dispatchEvent(new KeyboardEvent("keydown", { bubbles: true, cancelable: true, key: "Enter" }))
    })()`)
    await cdp.waitFor(`document.querySelector('[data-testid="pg-detail"]') !== null && document.querySelector('[data-testid="pg-detail"] .pg-metric-history') === null`, "Activity detail with charts hidden")
    await waitForRequests(() => snapshotRequests("pg_stat_activity").length > activitySnapshotsBeforeHiddenDetail)
    await delay(100)
    assert.equal(historyRequests("pg_stat_activity").length, visibleActivityHistoryCount)
    assert.equal(await cdp.evaluate(`document.querySelector('[data-testid="pg-exact-query"]')?.textContent`), "select artifact_wire_contract")
    await cdp.evaluate(`window.dispatchEvent(new KeyboardEvent("keydown", { bubbles: true, cancelable: true, key: "Escape" }))`)
    await cdp.waitFor(`document.querySelector('[data-testid="pg-detail"]') === null`, "hidden Activity detail close")
    await cdp.evaluate(`document.querySelector('[data-testid="charts-toggle"]').click()`)
    await cdp.waitFor(`document.querySelector('.timeline-shell') !== null`, "activity charts restored")
    await cdp.evaluate(`([...document.querySelectorAll('.section-bar__tabs button')].find((button) => button.textContent === "Tables")).click()`)
    await cdp.waitFor(`document.querySelector('[data-testid="pg-tables-table"] .entity-row') !== null`, "the relation table", 15_000)
    const relationHistoryBefore = historyRequests("pg_stat_user_tables").length
    await cdp.evaluate(`(() => {
      const row = document.querySelector('[data-testid="pg-tables-table"] .entity-row')
      row.focus()
      row.dispatchEvent(new KeyboardEvent("keydown", { bubbles: true, cancelable: true, key: "Enter" }))
    })()`)
    await cdp.waitFor(`document.querySelector('.pg-metric-history') !== null`, "the relation history panel")
    await waitForRequests(() => historyRequests("pg_stat_user_tables").length > relationHistoryBefore)
    await settleLayout(cdp)
    const shownRelationHeight = await cdp.evaluate(`document.querySelector('[data-testid="pg-tables-table"] .entity-scroll').getBoundingClientRect().height`)
    await cdp.evaluate(`window.dispatchEvent(new KeyboardEvent("keydown", { bubbles: true, cancelable: true, key: "Escape" }))`)
    await cdp.waitFor(`document.querySelector('[data-testid="pg-relation-detail"]') === null && document.activeElement === document.querySelector('[data-testid="pg-tables-table"] .entity-row')`, "relation detail close and row focus restore")
    await cdp.evaluate(`document.activeElement.dispatchEvent(new KeyboardEvent("keydown", { bubbles: true, cancelable: true, key: "Enter" }))`)
    await cdp.waitFor(`document.querySelector('[data-testid="pg-relation-detail"] .pg-metric-history') !== null`, "the reopened relation history")
    await waitForRequests(() => historyRequests("pg_stat_user_tables").length > relationHistoryBefore + 1)
    const visibleRelationHistoryCount = historyRequests("pg_stat_user_tables").length
    await cdp.evaluate(`document.querySelector('[data-testid="charts-toggle"]').click()`)
    await cdp.waitFor(`document.querySelector('.charts-hidden') !== null && document.querySelector('.uplot-figure, .series-chart, .timeline-shell, .timeline-empty, .pg-metric-history') === null`, "all relation charts hidden")
    await settleLayout(cdp)
    const hiddenRelationHeight = await cdp.evaluate(`document.querySelector('[data-testid="pg-tables-table"] .entity-scroll').getBoundingClientRect().height`)
    assert.ok(hiddenRelationHeight > shownRelationHeight + 100, JSON.stringify({ hiddenRelationHeight, shownRelationHeight }))
    await cdp.evaluate(`window.dispatchEvent(new KeyboardEvent("keydown", { bubbles: true, cancelable: true, key: "Escape" }))`)
    await cdp.waitFor(`document.querySelector('[data-testid="pg-relation-detail"]') === null`, "hidden relation detail close")
    await cdp.evaluate(`document.activeElement.dispatchEvent(new KeyboardEvent("keydown", { bubbles: true, cancelable: true, key: "Enter" }))`)
    await cdp.waitFor(`document.querySelector('[data-testid="pg-relation-detail"]') !== null && document.querySelector('[data-testid="pg-relation-detail"] .pg-metric-history') === null`, "relation detail reopened with charts hidden")
    await delay(100)
    assert.equal(historyRequests("pg_stat_user_tables").length, visibleRelationHistoryCount)
    assert.equal(await cdp.evaluate(`document.querySelector('[data-testid="pg-tables-table"] .entity-row') !== null`), true)

    const hiddenSystemSnapshotsBefore = snapshotRequests("os_cpu").length
    const hiddenSystemHistoryBefore = historyRequests("os_cpu").length
    await cdp.evaluate(`([...document.querySelectorAll('.source-tabs button')].find((button) => button.textContent.trim() === 'Host')).click()`)
    await cdp.waitFor(`document.querySelector('.section-tabs [role="tab"]:first-child') !== null`, "Host sections")
    await cdp.evaluate(`([...document.querySelectorAll('.source-tabs button')].find((button) => button.textContent.trim() === 'Host')).click()`)
    await cdp.waitFor(`document.querySelector('.system-main') !== null`, "System with charts hidden")
    await waitForRequests(() => snapshotRequests("os_cpu").length > hiddenSystemSnapshotsBefore)
    await delay(100)
    assert.equal(historyRequests("os_cpu").length, hiddenSystemHistoryBefore)
    assert.equal(await cdp.evaluate(`document.querySelector('.uplot-figure, .series-chart, .timeline-shell, .timeline-empty, .use-table, .use-history, .system-entity-history') === null`), true)
    const hiddenSummaryBefore = historyRequests("os_process_summary").length
    await cdp.evaluate(`document.querySelector('[data-testid="process-tab"]').click()`)
    await cdp.waitFor(`document.querySelector('.process-table') !== null`, "Processes with charts hidden")
    await waitForRequests(() => historyRequests("os_process_summary").length > hiddenSummaryBefore)
    await cdp.waitFor(`document.querySelector('[data-testid="process-summary-status"]')?.textContent === "No data in the selected hour"`, "visible process cards retained with charts hidden")
    assert.equal(await cdp.evaluate(`document.querySelector('.uplot-figure, .series-chart, .timeline-shell, .timeline-empty, .process-summary-history, .process-history') === null`), true)
    await cdp.evaluate(`([...document.querySelectorAll('.source-tabs button')].find((button) => button.textContent === "Events")).click()`)
    await cdp.waitFor(`document.querySelector('[data-testid="events-console"]') !== null`, "Events with charts hidden")
    assert.equal(await cdp.evaluate(`document.querySelector('.uplot-figure, .series-chart, .timeline-shell, .timeline-empty') === null`), true)

    const persistedSystemHistoryBefore = historyRequests("os_cpu").length
    const persistedSystemSnapshotsBefore = snapshotRequests("os_cpu").length
    await cdp.send("Page.navigate", { url: `${origin}/?at=${AT}&view=host.overview` })
    await cdp.waitFor(`document.querySelector('[data-testid="charts-toggle"]')?.getAttribute("aria-label") === "Show charts" && document.querySelector('.system-main') !== null`, "the persisted hidden preference", 15_000)
    await waitForRequests(() => snapshotRequests("os_cpu").length > persistedSystemSnapshotsBefore)
    await delay(100)
    assert.equal(historyRequests("os_cpu").length, persistedSystemHistoryBefore)
    assert.equal(await cdp.evaluate(`localStorage.getItem("kronika.charts")`), "0")
    await cdp.evaluate(`document.querySelector('[data-testid="charts-toggle"]').click()`)
    await cdp.waitFor(`document.querySelector('.timeline-shell') !== null`, "charts shown again")
    assert.deepEqual(page.errors, [])
    assert.deepEqual(page.external, [])
  } finally {
    socket?.close()
    await stopBrowser(browser)
    await new Promise((resolve) => server.close(resolve))
    await removeBrowserProfile(profile)
  }
})

test("narrow controls stay contained and help never changes selection", { timeout: 60_000 }, async () => {
  const html = gunzipSync(await readFile(ARTIFACT))
  const authState = { valid: true }
  let historyFailure = false
  const server = createServer((request, response) => {
    const url = new URL(request.url ?? "/", "http://127.0.0.1")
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
      if (url.searchParams.has("section") && historyFailure) return ndjson(response, [{ record: "error", error: "history unavailable" }])
      return ndjson(response, url.searchParams.has("section") ? [] : [
        ...timelineRecords(HOUR),
        { record: "lane_context", segment_id: SEGMENT, postgresql_interval_seconds: null, environment: 0 },
        { record: "lane", segment_id: SEGMENT, lane: "cpu_busy", ts: String(AT), value: 42 },
      ])
    }
    if (url.pathname === `/api/segments/${SEGMENT}/snapshot`) {
      return ndjson(response, url.searchParams.getAll("section").includes("pg_stat_activity") ? snapshotRecords() : systemSnapshotRecords())
    }
    response.writeHead(404)
    response.end()
  })
  await new Promise((resolve, reject) => {
    server.once("error", reject)
    server.listen(0, "127.0.0.1", resolve)
  })
  const address = server.address()
  if (address === null || typeof address === "string") throw new Error("narrow browser server has no TCP address")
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
    await cdp.send("Emulation.setDeviceMetricsOverride", { deviceScaleFactor: 1, height: 900, mobile: false, width: 480 })
    await cdp.send("Emulation.setTouchEmulationEnabled", { enabled: true, maxTouchPoints: 5 })
    await cdp.send("Network.setCookie", { name: "kronika_session", url: origin, value: SESSION_COOKIE.slice(SESSION_COOKIE.indexOf("=") + 1) })
    await cdp.send("Page.navigate", { url: `${origin}/?at=${AT}&view=host.overview` })
    await cdp.waitFor(`document.querySelector('[data-testid="use-table"]') !== null`, "the host ledger", 15_000)
    await cdp.waitFor(`document.querySelector('[data-testid="use-toggle-cpu"]') !== null`, "the cpu ledger row", 15_000)
    await cdp.evaluate(`(() => { const toggle = document.querySelector('[data-testid="use-toggle-cpu"]'); if (toggle && toggle.getAttribute("aria-expanded") !== "true") toggle.click() })()`)
    await cdp.waitFor(`document.querySelector('[data-testid="system-metric-cpu_used_cores"]') !== null`, "the narrow System view", 15_000)
    await settleLayout(cdp)

    const closed = await cdp.evaluate(`(() => {
      const actions = document.querySelector('.top-actions').getBoundingClientRect()
      return {
        actions: { left: actions.left, right: actions.right, width: actions.width },
        client: document.documentElement.clientWidth,
        coarse: matchMedia('(pointer: coarse)').matches,
        nested: document.querySelectorAll('button button').length,
        scroll: document.documentElement.scrollWidth,
        topbarScroll: document.querySelector('.topbar').scrollWidth,
      }
    })()`)
    assert.equal(closed.coarse, true)
    assert.equal(closed.nested, 0)
    assert.ok(closed.actions.left >= 0 && closed.actions.right <= closed.client, JSON.stringify(closed))
    assert.ok(closed.scroll <= closed.client && closed.topbarScroll <= closed.client, JSON.stringify(closed))

    await cdp.evaluate(`document.querySelector('[data-testid="locale-ru"]').click()`)
    await settleLayout(cdp)
    const russianActions = await cdp.evaluate(`(() => {
      const actions = document.querySelector('.top-actions').getBoundingClientRect()
      return {
        client: document.documentElement.clientWidth,
        left: actions.left,
        right: actions.right,
        scroll: document.documentElement.scrollWidth,
        topbarScroll: document.querySelector('.topbar').scrollWidth,
      }
    })()`)
    assert.ok(russianActions.left >= 0 && russianActions.right <= russianActions.client, JSON.stringify(russianActions))
    assert.ok(russianActions.scroll <= russianActions.client && russianActions.topbarScroll <= russianActions.client, JSON.stringify(russianActions))
    await cdp.evaluate(`document.querySelector('[data-testid="locale-en"]').click()`)
    await settleLayout(cdp)

    await cdp.evaluate(`document.querySelector('[data-testid="hour-picker-trigger"]').click()`)
    await cdp.waitFor(`document.querySelector('[data-testid="hour-popover"]') !== null`, "the narrow hour popover")
    await settleLayout(cdp)
    const popover = await cdp.evaluate(`(() => {
      const rect = document.querySelector('[data-testid="hour-popover"]').getBoundingClientRect()
      return { client: document.documentElement.clientWidth, left: rect.left, right: rect.right, scroll: document.documentElement.scrollWidth }
    })()`)
    assert.ok(popover.left >= 0 && popover.right <= popover.client && popover.scroll <= popover.client, JSON.stringify(popover))
    await cdp.evaluate(`window.dispatchEvent(new KeyboardEvent('keydown', { bubbles: true, cancelable: true, key: 'Escape' }))`)
    await cdp.waitFor(`document.querySelector('[data-testid="hour-popover"]') === null`, "Escape closing the hour popover")
    assert.equal(await cdp.evaluate(`document.activeElement?.dataset.testid`), "hour-picker-trigger")

    await cdp.waitFor(`document.querySelector('[data-testid="use-toggle-cpu"]') !== null`, "the cpu ledger row", 15_000)
    await cdp.evaluate(`(() => { const toggle = document.querySelector('[data-testid="use-toggle-cpu"]'); if (toggle && toggle.getAttribute("aria-expanded") !== "true") toggle.click() })()`)
    await cdp.waitFor(`document.querySelector('[data-testid="system-metric-cpu_used_cores"]') !== null`, "the CPU chips")
    await cdp.evaluate(`document.querySelector('[data-testid="system-metric-cpu_used_cores"]').click()`)
    const selectedMetric = await cdp.evaluate(`document.querySelector('[data-testid="system-group-chart-cpu"] button[aria-pressed="true"]')?.dataset.testid`)
    await cdp.evaluate(`document.querySelector('.use-header-cell .help-dot').click()`)
    await cdp.waitFor(`document.querySelector('[role="tooltip"]') !== null`, "the USE methodology help")
    assert.equal(await cdp.evaluate(`document.querySelector('[data-testid="system-group-chart-cpu"] button[aria-pressed="true"]')?.dataset.testid`), selectedMetric)
    await cdp.evaluate(`document.body.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, pointerType: 'touch' }))`)

    const selectedLane = await cdp.evaluate(`document.querySelector('.lane-select[aria-pressed="true"]')?.textContent`)
    await cdp.evaluate(`(() => {
      const other = [...document.querySelectorAll('.lane-label')].find((lane) => lane.querySelector('.lane-select').getAttribute('aria-pressed') !== 'true')
      other.querySelector('.help-dot').click()
    })()`)
    await cdp.waitFor(`document.querySelector('[role="tooltip"]') !== null`, "the timeline lane help")
    assert.equal(await cdp.evaluate(`document.querySelector('.lane-select[aria-pressed="true"]')?.textContent`), selectedLane)
    await cdp.evaluate(`document.body.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, pointerType: 'touch' }))`)

    await cdp.evaluate(`document.querySelectorAll('.source-tabs button')[2].click()`)
    await cdp.waitFor(`document.querySelector('.section-bar__tabs') !== null`, "the PostgreSQL tabs", 15_000)
    await cdp.evaluate(`([...document.querySelectorAll('.section-bar__tabs button')].find((button) => button.textContent.includes('Activity')) ?? document.querySelectorAll('.section-bar__tabs button')[1]).click()`)
    await cdp.waitFor(`document.querySelector('[data-testid="pg-activity-table"] .entity-header-cell > .label-help .help-dot') !== null`, "the Activity header help", 15_000)
    const headerHelp = await cdp.evaluate(`(() => {
      const button = document.querySelector('[data-testid="pg-activity-table"] .entity-header-cell > .label-help .help-dot')
      button.scrollIntoView({ block: "nearest", inline: "nearest" })
      const rect = button.getBoundingClientRect()
      const style = getComputedStyle(button.closest('.label-help'))
      const after = getComputedStyle(button, "::after")
      const x = rect.left + rect.width / 2
      const y = rect.top + rect.height / 2
      // The mark stays small; the touch target grows invisibly via ::after,
      // and every side of it has to survive the cell and the scroll port.
      const reach = (dx, dy) => {
        let grown = 0
        for (let step = 1; step <= 15; step += 1) {
          if (document.elementFromPoint(x + dx * step, y + dy * step) !== button) break
          grown = step
        }
        return grown
      }
      button.click()
      return {
        afterContent: after.content,
        afterInset: after.inset,
        height: rect.height,
        opacity: style.opacity,
        pointerEvents: style.pointerEvents,
        reach: { down: reach(0, 1), left: reach(-1, 0), right: reach(1, 0), up: reach(0, -1) },
        width: rect.width,
      }
    })()`)
    assert.deepEqual(
      [headerHelp.afterContent, headerHelp.afterInset, headerHelp.height, headerHelp.opacity, headerHelp.pointerEvents, headerHelp.width],
      ['""', "-11px", 14, "1", "auto", 14],
      JSON.stringify(headerHelp),
    )
    // 36x36 around a 14px mark, reached from every side. Flush against the
    // table's scroll port the right half used to be clipped to 6px; the mark
    // now steps in and the port keeps scroll padding, and nothing of the
    // neighbouring column is taken.
    for (const [side, reach] of Object.entries(headerHelp.reach)) {
      assert.ok(reach >= 14 && reach <= 15, `${side} touch reach: ${JSON.stringify(headerHelp)}`)
    }
    assert.ok(
      headerHelp.width + headerHelp.reach.left + headerHelp.reach.right >= 42
        && headerHelp.height + headerHelp.reach.up + headerHelp.reach.down >= 42,
      `complete touch target: ${JSON.stringify(headerHelp)}`,
    )
    await cdp.waitFor(`document.querySelector('[role="tooltip"]') !== null`, "the first-touch table help")
    assert.equal(await cdp.evaluate(`document.querySelectorAll('button button').length`), 0)

    await cdp.evaluate(`document.body.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, pointerType: 'touch' }))`)
    historyFailure = true
    await cdp.evaluate(`document.querySelector('[data-testid="pg-activity-table"] .entity-row').click()`)
    await cdp.waitFor(`document.querySelector('[data-testid="pg-detail"]') !== null`, "the Activity detail")
    await cdp.evaluate(`([...document.querySelectorAll('.inspector-tabs button')].find((button) => button.textContent === 'Chart')).click()`)
    await cdp.waitFor(`document.querySelector('.inspector-chart-slot [data-testid="series-status"][data-status="error"]') !== null`, "the Activity history error")
    assert.equal(await cdp.evaluate(`document.querySelector('.inspector-chart-slot [data-testid="series-status"][data-status="error"]').textContent`), "Could not load history")
    const failedHistory = await cdp.evaluate(`(() => {
      const detail = document.querySelector('.inspector-chart-slot')
      const status = detail.querySelector('[data-testid="series-status"][data-status="error"]').getBoundingClientRect()
      return { chart: detail.querySelector('.uplot-host') !== null, statusHeight: status.height, text: detail.querySelector('.series-chart')?.textContent ?? '' }
    })()`)
    assert.equal(failedHistory.chart, true, JSON.stringify(failedHistory))
    assert.ok(failedHistory.statusHeight <= 40, JSON.stringify(failedHistory))
    historyFailure = false

    await cdp.evaluate(`document.body.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, pointerType: 'touch' }))`)
    await cdp.send("Emulation.setDeviceMetricsOverride", { deviceScaleFactor: 1, height: 900, mobile: false, width: 960 })
    await cdp.evaluate(`([...document.querySelectorAll('.source-tabs button')].find((button) => button.textContent.trim() === 'Host')).click()`)
    await cdp.waitFor(`document.querySelector('[data-testid="use-toggle-cpu"]') !== null`, "the cpu ledger row", 15_000)
    await cdp.evaluate(`(() => { const toggle = document.querySelector('[data-testid="use-toggle-cpu"]'); if (toggle && toggle.getAttribute("aria-expanded") !== "true") toggle.click() })()`)
    await cdp.waitFor(`document.querySelector('[data-testid="system-metric-cpu_used_cores"]') !== null`, "the 960px System view", 15_000)
    await settleLayout(cdp)
    await cdp.evaluate(`document.querySelector('[data-testid="hour-picker-trigger"]').click()`)
    await cdp.waitFor(`document.querySelector('[data-testid="hour-popover"]') !== null`, "the 960px hour popover")
    const standard = await cdp.evaluate(`(() => {
      const actions = document.querySelector('.top-actions').getBoundingClientRect()
      const popover = document.querySelector('[data-testid="hour-popover"]').getBoundingClientRect()
      const client = document.documentElement.clientWidth
      return { actionsLeft: actions.left, actionsRight: actions.right, client, popoverLeft: popover.left, popoverRight: popover.right, scroll: document.documentElement.scrollWidth }
    })()`)
    assert.ok(standard.actionsLeft >= 0 && standard.actionsRight <= standard.client, JSON.stringify(standard))
    assert.ok(standard.popoverLeft >= 0 && standard.popoverRight <= standard.client && standard.scroll <= standard.client, JSON.stringify(standard))
    for (const width of [521, 580, 600, 760, 761]) {
      await cdp.evaluate(`window.dispatchEvent(new KeyboardEvent('keydown', { bubbles: true, cancelable: true, key: 'Escape' }))`)
      await cdp.send("Emulation.setDeviceMetricsOverride", { deviceScaleFactor: 1, height: 900, mobile: false, width })
      await settleLayout(cdp)
      await cdp.evaluate(`document.querySelector('[data-testid="hour-picker-trigger"]').click()`)
      await cdp.waitFor(`document.querySelector('[data-testid="hour-popover"]') !== null`, `the ${width}px hour popover`)
      const intermediate = await cdp.evaluate(`(() => {
        const rect = document.querySelector('[data-testid="hour-popover"]').getBoundingClientRect()
        const client = document.documentElement.clientWidth
        return { client, left: rect.left, right: rect.right, scroll: document.documentElement.scrollWidth }
      })()`)
      assert.ok(intermediate.left >= 0 && intermediate.right <= intermediate.client && intermediate.scroll <= intermediate.client, `${width}:${JSON.stringify(intermediate)}`)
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

// A narrow-width rule declared before the base value it must beat loses the
// cascade and does nothing. Both of these shipped that way and passed review,
// because the responsive suite matches the text of the stylesheet rather than
// what the browser resolves. Assert the resolved geometry instead.
test("phone width keeps narrow rules winning and nothing reserving height", { timeout: 60_000 }, async () => {
  const html = gunzipSync(await readFile(ARTIFACT))
  const authState = { valid: true }
  const server = createServer((request, response) => {
    const url = new URL(request.url ?? "/", "http://127.0.0.1")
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
      return ndjson(response, url.searchParams.has("section") ? [] : [
        ...timelineRecords(HOUR),
        { record: "lane_context", segment_id: SEGMENT, postgresql_interval_seconds: null, environment: 0 },
        { record: "lane", segment_id: SEGMENT, lane: "cpu_busy", ts: String(AT), value: 42 },
      ])
    }
    if (url.pathname === `/api/segments/${SEGMENT}/snapshot`) return ndjson(response, systemSnapshotRecords())
    response.writeHead(404)
    response.end()
  })
  await new Promise((resolve, reject) => {
    server.once("error", reject)
    server.listen(0, "127.0.0.1", resolve)
  })
  const address = server.address()
  if (address === null || typeof address === "string") throw new Error("cascade browser server has no TCP address")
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
    await cdp.send("Emulation.setDeviceMetricsOverride", { deviceScaleFactor: 1, height: 915, mobile: true, width: 412 })
    await cdp.send("Emulation.setTouchEmulationEnabled", { enabled: true, maxTouchPoints: 5 })
    await cdp.send("Network.setCookie", { name: "kronika_session", url: origin, value: SESSION_COOKIE.slice(SESSION_COOKIE.indexOf("=") + 1) })
    await cdp.send("Page.navigate", { url: `${origin}/?at=${AT}&view=host.overview` })
    await cdp.waitFor(`document.querySelector('[data-testid="use-table"] .use-row') !== null`, "a host ledger row", 15_000)
    await settleLayout(cdp)

    const resolved = await cdp.evaluate(`(() => {
      const row = document.querySelector('[data-testid="use-table"] .use-row')
      const tracks = getComputedStyle(row).gridTemplateColumns.split(" ")
      const name = row.querySelector('.use-resource')
      const cell = row.querySelector('.use-cell')
      return {
        client: document.documentElement.clientWidth,
        first: tracks[0], tracks: tracks.length,
        nameSpans: name === null ? null : Math.round(name.getBoundingClientRect().width),
        nameBottom: name === null ? null : Math.round(name.getBoundingClientRect().bottom),
        cellTop: cell === null ? null : Math.round(cell.getBoundingClientRect().top),
        rowWidth: Math.round(row.getBoundingClientRect().width),
      }
    })()`)
    // At or below 520px four columns left a reading 88px for a label, a number
    // and its help mark. The resource name takes the whole row and the three
    // readings share the width under it.
    assert.equal(resolved.client, 412, JSON.stringify(resolved))
    assert.equal(resolved.tracks, 3, JSON.stringify(resolved))
    assert.equal(resolved.nameSpans, resolved.rowWidth, JSON.stringify(resolved))
    assert.ok(resolved.cellTop >= resolved.nameBottom - .5, JSON.stringify(resolved))

    // A phone has no room for a reserved list height or a strip that stacks
    // its readings; both pushed real rows below the fold.
    await cdp.send("Page.navigate", { url: `${origin}/?at=${AT}&view=events` })
    await cdp.waitFor(`document.querySelector('[data-testid="events-console"]') !== null`, "the events console", 15_000)
    await settleLayout(cdp)
    const console412 = await cdp.evaluate(`(() => {
      const shell = document.querySelector('[data-testid="events-console"]')
      const reserving = [...shell.querySelectorAll("div")].filter((el) => getComputedStyle(el).minHeight === "390px")
      return { reserving: reserving.length, divs: shell.querySelectorAll("div").length }
    })()`)
    assert.ok(console412.divs > 0, JSON.stringify(console412))
    assert.equal(console412.reserving, 0, JSON.stringify(console412))

    await cdp.send("Page.navigate", { url: `${origin}/?at=${AT}&view=processes` })
    await cdp.waitFor(`document.querySelector('.process-summary-inline') !== null`, "the process summary strip", 15_000)
    await settleLayout(cdp)
    const strip = await cdp.evaluate(`(() => {
      const el = document.querySelector('.process-summary-inline')
      return { overflowX: getComputedStyle(el).overflowX, wrap: getComputedStyle(el).flexWrap }
    })()`)
    assert.equal(strip.wrap, "nowrap", JSON.stringify(strip))
    assert.equal(strip.overflowX, "auto", JSON.stringify(strip))

    assert.deepEqual(page.errors, [])
    assert.deepEqual(page.external, [])
  } finally {
    socket?.close()
    await stopBrowser(browser)
    await new Promise((resolve) => server.close(resolve))
    await removeBrowserProfile(profile)
  }
})

test("automatic metric survives delayed lanes and Back while an unavailable choice stays escapable", { timeout: 60_000 }, async () => {
  const html = gunzipSync(await readFile(ARTIFACT))
  let held = null
  let hold = true
  const records = () => [
    ...timelineRecords().filter(record => record.record !== "lane" || !["disk_busy", "disk_queue", "pg_waiting"].includes(record.lane)),
    { record: "lane", segment_id: SEGMENT, lane: "pg_waiting", ts: String(AT), value: 1 },
    { record: "lane", segment_id: SEGMENT, lane: "disk_busy", ts: String(AT), value: 60, device: { major: 8, minor: 0, name: "sda", scope: 0 } },
    { record: "lane", segment_id: SEGMENT, lane: "disk_queue", ts: String(AT), value: 0.8, device: { major: 8, minor: 0, name: "sda", scope: 0 } },
  ]
  const server = createServer((request, response) => {
    const url = new URL(request.url, "http://127.0.0.1")
    if (url.pathname === "/") { response.writeHead(200, { "Content-Type": "text/html" }); response.end(html); return }
    if (url.pathname === "/auth/session") { response.writeHead(204); response.end(); return }
    if (url.pathname === "/api/instance-label") return answerInstanceLabel(response)
    if (url.pathname === "/api/snapshot/neighbor") return answerSnapshotNeighbor(url, response)
    if (url.pathname === "/api/heatmap") return answerHeatmap(url, response)
    if (url.pathname === "/api/hour") {
      if (url.searchParams.has("section")) return ndjson(response, [])
      if (url.searchParams.get("part") === "lanes" && hold) { held = response; return }
      return ndjson(response, records())
    }
    if (url.pathname.endsWith("/snapshot")) return ndjson(response, snapshotRecords())
    return ndjson(response, [])
  })
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve))
  const origin = `http://127.0.0.1:${server.address().port}`
  const profile = await mkdtemp(join(tmpdir(), "b-"))
  const browser = launchBrowser(profile)
  let socket
  const page = { errors: [], external: [], responses: [] }
  try {
    socket = await pageSocket(await browserDebugPort(profile, browser))
    const cdp = cdpSession(socket)
    trackPage(socket, origin, page)
    await enablePage(cdp)
    await cdp.send("Page.navigate", { url: `${origin}/?at=${AT}&view=pg.activity` })
    await waitForRequests(() => held !== null)
    const picker = `document.querySelector('[data-testid="timeline-preview-metric-select"]')`
    const lane = `new URL(location.href).searchParams.get("lane")`
    await cdp.waitFor(`${picker}?.value === "pg_waiting"`, "automatic pending primary")
    assert.equal(await cdp.evaluate(lane), null)
    hold = false
    ndjson(held, records()); held = null
    await cdp.waitFor(`${picker}?.querySelector('option[value="disk_busy"]') !== null`, "loaded Disk choice")
    assert.equal(await cdp.evaluate(lane), null)
    await cdp.evaluate(`[...document.querySelectorAll('.lane-select')].find(button => button.textContent.includes("Disk")).click()`)
    await cdp.waitFor(`${lane} === "disk_busy" && ${picker}.value === "disk_busy"`, "explicit Disk").catch(async error => { throw new Error(`${error.message}: ${JSON.stringify(await cdp.evaluate(`({ url: location.href, errors: ${JSON.stringify(page.errors)}, body: document.body.innerText, picker: ${picker}?.value, selected: document.querySelector('.lane-select[aria-pressed="true"]')?.textContent })`))}`) })
    assert.equal(await cdp.evaluate('new URL(location.href).searchParams.get("at")'), String(AT))
    await cdp.evaluate('history.back()')
    await cdp.waitFor(`${lane} === null && ${picker}.value === "pg_waiting"`, "Back restores automatic primary")
    const pidHeader = `[...document.querySelectorAll('[data-testid="pg-activity-table"] [role="columnheader"]')].find(header => header.textContent.includes("PID"))`
    await cdp.waitFor(`${pidHeader} !== undefined`, "Activity PID header")
    await cdp.evaluate(`${pidHeader}.querySelector('button').click()`)
    await cdp.waitFor(`new URL(location.href).searchParams.get("sort")?.replace("-", "") === "pid"`, "PID order in URL")
    const sortedAddress = await cdp.evaluate('location.search')
    const sortedDirection = await cdp.evaluate(`${pidHeader}.getAttribute("aria-sort")`)
    await cdp.evaluate(`[...document.querySelectorAll('.source-tabs button')].find(button => button.textContent === "Host").click()`)
    await cdp.waitFor('new URL(location.href).searchParams.get("view") === "host"', "Host navigation")
    await cdp.evaluate('history.back()')
    await cdp.waitFor(`location.search === ${JSON.stringify(sortedAddress)} && ${pidHeader}?.getAttribute("aria-sort") === ${JSON.stringify(sortedDirection)}`, "cross-view Back restores Activity sort")
    await cdp.send("Page.navigate", { url: `${origin}/?at=${AT}&view=pg.activity&lane=host_disk` })
    await cdp.waitFor(`${picker}?.value === "host_disk" && ${picker}.querySelector('option[value="disk_busy"]') !== null`, "unavailable explicit lane keeps controls")
    assert.equal(await cdp.evaluate(lane), "host_disk")
    await cdp.send("Emulation.setDeviceMetricsOverride", { deviceScaleFactor: 1, height: 800, mobile: false, width: 360 })
    await cdp.evaluate(`(() => { const select = ${picker}; select.value = "disk_busy"; select.dispatchEvent(new Event("change", { bubbles: true })) })()`)
    await cdp.waitFor(`${lane} === "disk_busy" && ${picker}.value === "disk_busy"`, "narrow picker escapes unavailable lane")
  } finally {
    held?.end()
    socket?.close()
    await stopBrowser(browser)
    server.closeAllConnections()
    await new Promise(resolve => server.close(resolve))
    await removeBrowserProfile(profile)
  }
})
