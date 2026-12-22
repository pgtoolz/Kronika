import assert from "node:assert/strict"
import { mkdtemp, readFile } from "node:fs/promises"
import { createServer } from "node:http"
import { tmpdir } from "node:os"
import { join } from "node:path"
import test from "node:test"
import { gunzipSync } from "node:zlib"
import {
  AFTER_AT,
  answerInstanceLabel,
  answerSession,
  ARTIFACT,
  AT,
  BEFORE_AT,
  brokenNdjson,
  browserDebugPort,
  browserIsAuthenticated,
  cdpSession,
  enablePage,
  HOUR,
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
  answerHeatmap,
  answerSnapshotNeighbor,
  postgresSummaryRecords,
  snapshotRecords,
  snapshotTargetTimelineRecords,
  statementRecords,
  systemSnapshotRecords,
  targetedActivityRecords,
  targetedRelationRecords,
  targetedStatementRecords,
  timelineRecords,
} from "./artifact-records.mjs"

test("Statements scope widens for an explicit search and returns to the workload", { timeout: 60_000 }, async () => {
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
    if (url.pathname === "/api/instance-label") return answerInstanceLabel(response)
    if (url.pathname === "/api/snapshot/neighbor") return answerSnapshotNeighbor(url, response)
    if (url.pathname === "/api/heatmap") return answerHeatmap(url, response)
    if (url.pathname === "/api/catalog") return ndjson(response, [])
    if (url.pathname === "/api/hour") {
      const hour = Number(url.searchParams.get("from") ?? HOUR)
      if (url.searchParams.get("section") === "postgresql_summary") return ndjson(response, postgresSummaryRecords(hour))
      return ndjson(response, timelineRecords(hour))
    }
    if (url.pathname === `/api/segments/${SEGMENT}/snapshot`) {
      if (!url.searchParams.getAll("section").includes("pg_stat_statements")) return ndjson(response, snapshotRecords())
      // The server answers the scope it was asked for: the workload page hides the collector's row and counts it.
      if (url.searchParams.get("search") === "query_id:9007199254740993") {
        const at = Number(url.searchParams.get("at"))
        const count = at === AFTER_AT ? 1 : 0
        return ndjson(response, statementRecords(true, count).map((record) => {
          if (record.record === "snapshot_page") return { ...record, from: String(at - 5_000_000), to: String(at) }
          if (record.record !== "row") return record
          return { ...record, timestamp: String(at), values: [String(at), "9007199254740993", ...record.values.slice(2)] }
        }))
      }
      const workload = url.searchParams.get("scope") === "workload"
      return ndjson(response, statementRecords(true, workload ? 1 : 2, false, workload ? 1 : 2).map((record) => record.record === "snapshot_page"
        ? { ...record, excluded: workload ? "1" : "0" }
        : record.record !== "row" || record.ordinal === "91" ? record : {
          ...record,
          values: record.values.map((stored, index) => index === 7 ? "/* kronika:1.0.0 statements */ select monitor" : stored),
        }))
    }
    response.writeHead(404)
    response.end()
  })
  await new Promise((resolve, reject) => {
    server.once("error", reject)
    server.listen(0, "127.0.0.1", resolve)
  })
  const address = server.address()
  if (address === null || typeof address === "string") throw new Error("statement scope server has no TCP address")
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
    await cdp.send("Emulation.setDeviceMetricsOverride", { deviceScaleFactor: 1, height: 800, mobile: false, width: 1280 })
    await cdp.send("Network.setCookie", {
      name: "kronika_session",
      url: origin,
      value: SESSION_COOKIE.slice(SESSION_COOKIE.indexOf("=") + 1),
    })
    await cdp.send("Page.navigate", { url: `${origin}/?at=${AT}&view=pg.statements` })
    await cdp.waitFor(`document.querySelectorAll('[data-testid="pg-statements-table"] .entity-row').length === 1`, "the workload Statements page", 15_000)
    const scopeState = () => cdp.evaluate(`(() => ({
      checked: document.querySelector('[data-testid="statement-monitor-scope"] input')?.checked,
      locked: document.querySelector('[data-testid="statement-monitor-scope"] input')?.disabled,
      forced: document.querySelector('[data-testid="statement-monitor-scope"]')?.dataset.forced ?? null,
      count: document.querySelector('[data-testid="statement-monitor-count"]')?.textContent,
      rows: document.querySelectorAll('[data-testid="pg-statements-table"] .entity-row').length,
      ledger: document.querySelector('[data-testid="activity-pg_stat_statements"]') !== null,
    }))()`)
    const statementScopes = () => requests
      .filter(({ path, query }) => path === `/api/segments/${SEGMENT}/snapshot` && query.includes("pg_stat_statements"))
      .map(({ query }) => new URLSearchParams(query).get("scope"))
    assert.deepEqual(await scopeState(), { checked: false, locked: false, forced: null, count: "hidden: 1", rows: 1, ledger: true })
    assert.deepEqual(statementScopes(), ["workload"])

    // An explicit search must be able to reach the collector's own statements, so it widens the scope and locks the control.
    await cdp.evaluate(`(() => {
      const input = document.querySelector('[data-testid="table-filter"]')
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value").set.call(input, "monitor")
      input.dispatchEvent(new InputEvent("input", { bubbles: true, data: "monitor", inputType: "insertFromPaste" }))
      input.form.requestSubmit()
    })()`)
    await cdp.waitFor(`new URL(location.href).searchParams.get("find") === "monitor" && document.querySelectorAll('[data-testid="pg-statements-table"] .entity-row').length === 2`, "the widened search page", 15_000)
    assert.deepEqual(await scopeState(), { checked: true, locked: true, forced: "true", count: "shown", rows: 2, ledger: true })
    assert.equal(statementScopes().at(-1), null)
    assert.equal(await cdp.evaluate(`document.querySelector('[data-testid="statement-monitor-scope"]')?.getAttribute("title")`), "Shown: the filter or the opened row needs them")

    // Clearing the search returns the reader's own choice: the workload scope with its exact hidden count.
    await cdp.evaluate(`(() => {
      const input = document.querySelector('[data-testid="table-filter"]')
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value").set.call(input, "")
      input.dispatchEvent(new InputEvent("input", { bubbles: true, inputType: "deleteContentBackward" }))
      input.form.requestSubmit()
    })()`)
    await cdp.waitFor(`new URL(location.href).searchParams.get("find") === null && document.querySelectorAll('[data-testid="pg-statements-table"] .entity-row').length === 1`, "the restored workload page", 15_000)
    assert.deepEqual(await scopeState(), { checked: false, locked: false, forced: null, count: "hidden: 1", rows: 1, ledger: true })
    assert.equal(statementScopes().at(-1), "workload")

    const find = "query_id:9007199254740993"
    await cdp.send("Page.navigate", { url: `${origin}/?at=${AT}&view=pg.statements&find=${encodeURIComponent(find)}&lane=cpu_stall` })
    await cdp.waitFor(`document.querySelector('[data-testid="statement-next-snapshot"]') !== null`, "empty statement interval", 15_000)
    assert.equal(await cdp.evaluate(`(() => {
      const table = document.querySelector('[data-testid="pg-statements-table"]')
      const scroll = table.querySelector('.entity-scroll')
      const clear = table.querySelector('[data-testid="table-clear-filter"]').getBoundingClientRect()
      return scroll.scrollHeight <= scroll.clientHeight && clear.bottom <= scroll.getBoundingClientRect().bottom
    })()`), true)
    assert.equal(await cdp.evaluate('new URL(location.href).searchParams.get("at")'), String(AT))
    await cdp.evaluate(`document.querySelector('[data-testid="statement-next-snapshot"]').click()`)
    await cdp.waitFor(`new URL(location.href).searchParams.get("at") === "${AFTER_AT}" && document.querySelector('[data-testid="pg-statements-table"] .entity-row') !== null`, "next statement snapshot", 15_000)
    assert.equal(await cdp.evaluate('new URL(location.href).searchParams.get("find")'), find)
    assert.equal(await cdp.evaluate('new URL(location.href).searchParams.get("lane")'), "cpu_stall")
    assert.deepEqual(page.errors, [])
    assert.deepEqual(page.external, [])
  } finally {
    socket?.close()
    await stopBrowser(browser)
    await new Promise((resolve) => server.close(resolve))
    await removeBrowserProfile(profile)
  }
})

test("structured search pending state and snapshot targets preserve exact newest results", { timeout: 120_000 }, async () => {
  const html = gunzipSync(await readFile(ARTIFACT))
  const authState = { valid: true }
  let statementAttempts = 0
  let relationAttempts = 0
  let pendingSystemFailure = null
  let pendingActivityFailure = null
  let pendingStatementFailure = null
  let pendingRelationFailure = null
  let pendingProcessSearch = null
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
      return ndjson(response, url.searchParams.has("section") ? [] : snapshotTargetTimelineRecords())
    }
    if (url.pathname === `/api/segments/${SEGMENT}/snapshot`) {
      const at = Number(url.searchParams.get("at") ?? AT)
      const sections = url.searchParams.getAll("section")
      if (sections.includes("os_cpu")) {
        if (at === BEFORE_AT) { pendingSystemFailure = response; return }
        return ndjson(response, systemSnapshotRecords(false, at))
      }
      if (sections.includes("os_process")) {
        if (url.searchParams.get("search") === "cpu_cores>1") { pendingProcessSearch = response; return }
        return ndjson(response, snapshotRecords())
      }
      if (sections.includes("pg_stat_activity")) {
        if (at === BEFORE_AT) { pendingActivityFailure = response; return }
        return ndjson(response, targetedActivityRecords("activity_target_A", at))
      }
      if (sections.includes("pg_stat_statements")) {
        if (url.searchParams.get("search") === "target-b") {
          statementAttempts += 1
          if (statementAttempts === 1) { pendingStatementFailure = response; return }
          return ndjson(response, targetedStatementRecords("statement_target_B", 222))
        }
        return ndjson(response, targetedStatementRecords("statement_target_A", 111))
      }
      if (sections.includes("pg_stat_user_tables")) {
        if (url.searchParams.get("group") === "schema") {
          relationAttempts += 1
          if (relationAttempts === 1) { pendingRelationFailure = response; return }
          return ndjson(response, targetedRelationRecords(url, "relation_target_B", 444))
        }
        return ndjson(response, targetedRelationRecords(url, "relation_target_A", 333))
      }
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
  if (address === null || typeof address === "string") throw new Error("snapshot-target browser server has no TCP address")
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
    await cdp.send("Emulation.setDeviceMetricsOverride", { deviceScaleFactor: 1, height: 800, mobile: false, width: 1280 })
    await cdp.send("Network.setCookie", { name: "kronika_session", url: origin, value: SESSION_COOKIE.slice(SESSION_COOKIE.indexOf("=") + 1) })

    await cdp.send("Page.navigate", { url: `${origin}/?at=${AT}&view=host.overview` })
    await cdp.waitFor(`document.querySelector('[data-testid="use-table"]') !== null`, "the host ledger", 15_000)
    await cdp.waitFor(`document.querySelector('[data-testid="use-toggle-cpu"]') !== null`, "the cpu ledger row", 15_000)
    await cdp.evaluate(`(() => { const toggle = document.querySelector('[data-testid="use-toggle-cpu"]'); if (toggle && toggle.getAttribute("aria-expanded") !== "true") toggle.click() })()`)
    // CPU, memory and the device panel answer on their own sections now.
    await cdp.waitFor(`document.querySelector('[data-testid="system-metric-cpu_used_cores"]') !== null`, "ordinary System target A cpu", 15_000)
    await cdp.waitFor(`document.querySelector('[data-testid="use-toggle-memory"]') !== null`, "the memory ledger row", 15_000)
    await cdp.evaluate(`(() => { const toggle = document.querySelector('[data-testid="use-toggle-memory"]'); if (toggle && toggle.getAttribute("aria-expanded") !== "true") toggle.click() })()`)
    await cdp.waitFor(`document.querySelector('[data-testid="system-metric-mem_available"]') !== null`, "ordinary System target A memory", 15_000)
    await cdp.waitFor(`document.querySelector('[data-testid="use-toggle-disk"]') !== null`, "the disk ledger row", 15_000)
    await cdp.evaluate(`(() => { const toggle = document.querySelector('[data-testid="use-toggle-disk"]'); if (toggle && toggle.getAttribute("aria-expanded") !== "true") toggle.click() })()`)
    await cdp.waitFor(`document.querySelector('[data-testid="system-panel-os_diskstats"]')?.textContent.includes("device_target_A") === true`, "ordinary System target A devices", 15_000)
    await cdp.evaluate(`window.dispatchEvent(new KeyboardEvent("keydown", { bubbles: true, cancelable: true, key: "ArrowLeft" }))`)
    await cdp.waitFor(`new URL(location.href).searchParams.get("at") === "${BEFORE_AT}"`, "ordinary System target B")
    await waitForRequests(() => pendingSystemFailure !== null)
    await cdp.waitFor(`document.querySelector('[data-testid="cursor-behind"] .loading-ring') !== null`, "ordinary System target B loading", 15_000)
    // The last successful rows and derived readings stay visible while their
    // same-surface replacement is unresolved.
    assert.equal(await cdp.evaluate(`document.querySelector('[data-testid="system-metric-cpu_used_cores"]') !== null`), true)
    assert.equal(await cdp.evaluate(`document.querySelector('[data-testid="system-metric-mem_available"]') !== null`), true)
    assert.equal(await cdp.evaluate(`(() => {
      const panel = document.querySelector('[data-testid="system-panel-os_diskstats"]')
      return panel !== null && panel.querySelectorAll(".entity-row").length > 0
        && panel.textContent.includes("device_target_A") && panel.textContent.includes("Previous rows remain visible")
    })()`), true)
    brokenNdjson(pendingSystemFailure)
    pendingSystemFailure = null
    await cdp.waitFor(`document.querySelector('[data-testid="cursor-behind"]')?.classList.contains("cursor-missing") === true`, "ordinary System target B error", 15_000)
    assert.equal(await cdp.evaluate(`(() => {
      const panel = document.querySelector('[data-testid="system-panel-os_diskstats"]')
      return document.querySelector('[data-testid="system-metric-cpu_used_cores"]') !== null
        && document.querySelector('[data-testid="system-metric-mem_available"]') !== null
        && panel !== null && panel.textContent.includes("device_target_A")
        && panel.textContent.includes("Could not load rows. Previous rows remain visible.")
        && panel.querySelector('[role="alert"]') !== null
    })()`), true)
    assert.equal(await cdp.evaluate(`document.querySelector('[data-testid="hour-timeline"]') !== null`), true)

    await cdp.send("Page.navigate", { url: `${origin}/?at=${AT}&view=pg.activity` })
    await cdp.waitFor(`document.querySelector('[data-testid="pg-activity-table"]')?.textContent.includes("activity_target_A") === true`, "ordinary PostgreSQL target A", 15_000)
    await cdp.evaluate(`window.dispatchEvent(new KeyboardEvent("keydown", { bubbles: true, cancelable: true, key: "ArrowLeft" }))`)
    await cdp.waitFor(`new URL(location.href).searchParams.get("at") === "${BEFORE_AT}"`, "ordinary PostgreSQL target B")
    await waitForRequests(() => pendingActivityFailure !== null)
    await cdp.waitFor(`document.querySelector('[data-testid="cursor-behind"] .loading-ring') !== null`, "ordinary PostgreSQL target B loading", 15_000)
    assert.equal(await cdp.evaluate(`(() => {
      const table = document.querySelector('[data-testid="pg-activity-table"]')
      return table !== null && table.textContent.includes("activity_target_A")
        && table.textContent.includes("Previous rows remain visible") && table.querySelector('.entity-row') !== null
    })()`), true)
    brokenNdjson(pendingActivityFailure)
    pendingActivityFailure = null
    await cdp.waitFor(`document.querySelector('[data-testid="cursor-behind"]')?.classList.contains("cursor-missing") === true`, "ordinary PostgreSQL target B error", 15_000)
    assert.equal(await cdp.evaluate(`(() => {
      const table = document.querySelector('[data-testid="pg-activity-table"]')
      return table !== null && table.textContent.includes("activity_target_A")
        && table.textContent.includes("Could not load rows. Previous rows remain visible.")
        && table.querySelector('.entity-row') !== null && table.querySelector('[role="alert"]') !== null
    })()`), true)
    assert.equal(await cdp.evaluate(`document.querySelector('[data-testid="hour-timeline"]') !== null`), true)

    await cdp.send("Page.navigate", { url: `${origin}/?at=${AT}&view=pg.statements` })
    await cdp.waitFor(`document.querySelector('[data-testid="pg-statements-table"]')?.textContent.includes("statement_target_A") === true`, "dense statement target A", 15_000)
    assert.match(await cdp.evaluate(`document.querySelector('[data-testid="pg-statements-table"] [data-testid="table-status"]').textContent`), /Loaded 1 of 111/)
    const searchGeometry = async () => cdp.evaluate(`(() => {
      const table = document.querySelector('[data-testid="pg-statements-table"]')
      const status = table.querySelector('[data-testid="table-status"]')
      const scroll = table.querySelector('.entity-scroll')
      const filter = table.querySelector('[data-search-surface]')
      const rect = (node) => { const value = node.getBoundingClientRect(); return { bottom: value.bottom, height: value.height, left: value.left, right: value.right, top: value.top, width: value.width } }
      return {
        busy: table.getAttribute('aria-busy'),
        client: document.documentElement.clientWidth,
        filter: rect(filter),
        overflow: document.documentElement.scrollWidth > document.documentElement.clientWidth,
        scroll: rect(scroll),
        status: rect(status),
        table: rect(table),
      }
    })()`)
    const readySearchGeometry = new Map()
    for (const locale of ["en", "ru"]) {
      await cdp.evaluate(`document.querySelector('[data-testid="locale-${locale}"]').click()`)
      for (const width of [360, 800, 1280]) {
        await cdp.send("Emulation.setDeviceMetricsOverride", { deviceScaleFactor: 1, height: 800, mobile: false, width })
        await settleLayout(cdp)
        readySearchGeometry.set(`${locale}:${width}`, await searchGeometry())
      }
    }
    await cdp.evaluate(`document.querySelector('[data-testid="locale-en"]').click()`)
    await cdp.send("Emulation.setDeviceMetricsOverride", { deviceScaleFactor: 1, height: 800, mobile: false, width: 1280 })
    await cdp.evaluate(`(() => {
      const input = document.querySelector('[data-testid="table-filter"]')
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value").set.call(input, "target-b AND")
      input.dispatchEvent(new Event("input", { bubbles: true }))
      input.form.requestSubmit()
    })()`)
    await cdp.waitFor(`document.querySelector('[data-testid="table-filter"]')?.getAttribute("aria-invalid") === "true"`, "invalid search draft")
    assert.equal(pendingStatementFailure, null)
    assert.equal(statementAttempts, 0)
    assert.equal(await cdp.evaluate(`new URL(location.href).searchParams.get("find")`), null)
    await cdp.evaluate(`(() => {
      const input = document.querySelector('[data-testid="table-filter"]')
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value").set.call(input, "target-b")
      input.dispatchEvent(new Event("input", { bubbles: true }))
      input.form.requestSubmit()
    })()`)
    await waitForRequests(() => pendingStatementFailure !== null)
    await cdp.waitFor(`document.querySelector('[data-testid="pg-statements-table"] [data-testid="table-status"] [role="status"]') !== null`, "dense statement target B search status", 15_000)
    const loadingStatement = await cdp.evaluate(`(() => {
      const table = document.querySelector('[data-testid="pg-statements-table"]')
      const request = table.querySelector('[data-testid="table-status"] [role]')
      return {
        busy: table.getAttribute('aria-busy'),
        empty: table.querySelector('.table-empty')?.textContent ?? null,
        live: request?.getAttribute('aria-live'),
        role: request?.getAttribute('role'),
        rows: table.querySelectorAll('.entity-row').length,
        status: table.querySelector('[data-testid="table-status"]').textContent,
        text: table.textContent,
      }
    })()`)
    assert.equal(loadingStatement.rows, 1)
    assert.equal(loadingStatement.busy, "true")
    assert.equal(loadingStatement.live, "polite")
    assert.equal(loadingStatement.role, "status")
    assert.equal(loadingStatement.empty, null)
    assert.match(loadingStatement.text, /statement_target_A/)
    assert.match(loadingStatement.status, /Searching… Rows retained/)
    assert.doesNotMatch(loadingStatement.status, /Loaded|111|0 of 0/)
    for (const locale of ["en", "ru"]) {
      await cdp.evaluate(`document.querySelector('[data-testid="locale-${locale}"]').click()`)
      for (const width of [360, 800, 1280]) {
        await cdp.send("Emulation.setDeviceMetricsOverride", { deviceScaleFactor: 1, height: 800, mobile: false, width })
        await settleLayout(cdp)
        const pending = await searchGeometry()
        const ready = readySearchGeometry.get(`${locale}:${width}`)
        assert.ok(Math.abs(pending.status.height - ready.status.height) <= 1, `${locale}:${width}:status ${JSON.stringify({ pending, ready })}`)
        assert.ok(Math.abs(pending.scroll.height - ready.scroll.height) <= 1, `${locale}:${width}:scroll ${JSON.stringify({ pending, ready })}`)
        assert.equal(pending.busy, "true", `${locale}:${width}:busy`)
        assert.equal(pending.overflow, false, `${locale}:${width}:overflow ${JSON.stringify(pending)}`)
        assert.ok(pending.filter.left >= -1 && pending.filter.right <= pending.client + 1, `${locale}:${width}:filter ${JSON.stringify(pending)}`)
        const statusText = await cdp.evaluate(`document.querySelector('[data-testid="pg-statements-table"] [data-testid="table-status"]').textContent`)
        assert.match(statusText, locale === "ru" ? /Идёт поиск/ : /Searching/)
      }
    }
    await cdp.evaluate(`document.querySelector('[data-testid="locale-en"]').click()`)
    await cdp.send("Emulation.setDeviceMetricsOverride", { deviceScaleFactor: 1, height: 800, mobile: false, width: 1280 })
    brokenNdjson(pendingStatementFailure)
    pendingStatementFailure = null
    await cdp.waitFor(`document.querySelector('[data-testid="pg-statements-table"] [data-testid="table-status"] [role="alert"]') !== null`, "dense statement target B error", 15_000)
    const failedStatement = await cdp.evaluate(`(() => {
      const table = document.querySelector('[data-testid="pg-statements-table"]')
      return { rows: table.querySelectorAll('.entity-row').length, status: table.querySelector('[data-testid="table-status"]').textContent, text: table.textContent }
    })()`)
    assert.equal(failedStatement.rows, 1)
    assert.match(failedStatement.text, /statement_target_A/)
    assert.match(failedStatement.status, /Search failed. Rows retained./)
    assert.doesNotMatch(failedStatement.status, /Loaded|111/)
    await cdp.evaluate(`document.querySelector('[data-testid="table-paging"] button').click()`)
    await cdp.waitFor(`document.querySelector('[data-testid="pg-statements-table"]')?.textContent.includes("statement_target_B") === true`, "dense statement target B retry", 15_000)
    assert.match(await cdp.evaluate(`document.querySelector('[data-testid="pg-statements-table"] [data-testid="table-status"]').textContent`), /Loaded 1 of 222/)

    await cdp.send("Page.navigate", { url: `${origin}/?at=${AT}&lens=cpu&find=cpu_cores%3E1` })
    await waitForRequests(() => pendingProcessSearch !== null)
    await cdp.waitFor(`document.querySelector('[data-testid="process-table"] [data-testid="table-status"] [role="status"]') !== null`, "initial Process search pending", 15_000)
    const emptyPendingProcess = await cdp.evaluate(`(() => {
      const table = document.querySelector('[data-testid="process-table"]')
      return {
        busy: table.getAttribute('aria-busy'),
        empty: table.querySelector('.table-empty')?.textContent ?? null,
        rows: table.querySelectorAll('.entity-row').length,
        status: table.querySelector('[data-testid="table-status"]').textContent,
        text: table.textContent,
      }
    })()`)
    assert.equal(emptyPendingProcess.busy, "true")
    assert.equal(emptyPendingProcess.rows, 0)
    assert.match(emptyPendingProcess.empty, /Searching/)
    assert.match(emptyPendingProcess.status, /^Searching/)
    assert.doesNotMatch(emptyPendingProcess.text, /No rows match|Loaded 0 of 0/)
    ndjson(pendingProcessSearch, snapshotRecords())
    pendingProcessSearch = null
    await cdp.waitFor(`document.querySelectorAll('[data-testid="process-table"] .entity-row').length > 0 && document.querySelector('[data-testid="process-table"] [data-testid="table-status"] [role]') === null`, "initial Process search success", 15_000)

    await cdp.evaluate(`document.querySelectorAll('.source-tabs button')[2].click()`)
    await cdp.waitFor(`[...document.querySelectorAll('.section-bar__tabs button')].some((button) => button.textContent.includes('Activity'))`, "PostgreSQL surface before Activity", 15_000)
    await cdp.evaluate(`([...document.querySelectorAll('.section-bar__tabs button')].find((button) => button.textContent.includes('Activity'))).click()`)
    await cdp.waitFor(`document.querySelector('[data-testid="pg-activity-table"]') !== null`, "remembered Activity surface", 15_000)
    await cdp.evaluate(`document.querySelector('[data-testid="process-tab"]').click()`)
    await cdp.waitFor(`document.querySelector('[data-testid="process-tab"]')?.getAttribute('aria-current') === 'page'`, "Processes before scoped search", 15_000)
    await cdp.evaluate(`(() => {
      const input = document.querySelector('[data-testid="table-filter"]')
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value").set.call(input, "cpu_cores>1")
      input.dispatchEvent(new Event("input", { bubbles: true }))
      input.form.requestSubmit()
    })()`)
    await waitForRequests(() => pendingProcessSearch !== null)
    ndjson(pendingProcessSearch, snapshotRecords())
    pendingProcessSearch = null
    await cdp.waitFor(`new URL(location.href).searchParams.get("find") === "cpu_cores>1" && document.querySelector('[data-testid="process-table"] [data-testid="table-status"] [role]') === null`, "applied Process expression", 15_000)
    await cdp.evaluate(`document.querySelectorAll('.source-tabs button')[2].click()`)
    await cdp.waitFor(`new URL(location.href).searchParams.get("view") === "pg.activity" && document.querySelector('[data-testid="pg-activity-table"]') !== null`, "Process to Activity navigation", 15_000)
    const activityNavigation = await cdp.evaluate(`(() => ({
      error: document.querySelector('[data-testid="search-error"]')?.textContent ?? null,
      find: new URL(location.href).searchParams.get('find'),
      input: document.querySelector('[data-testid="table-filter"]')?.value ?? null,
    }))()`)
    assert.deepEqual(activityNavigation, { error: null, find: null, input: "" })
    await cdp.evaluate(`history.back()`)
    await cdp.waitFor(`new URL(location.href).searchParams.get("find") === "cpu_cores>1" && document.querySelector('[data-testid="process-tab"]')?.getAttribute('aria-current') === 'page'`, "Back restoring Process expression", 15_000)
    await waitForRequests(() => pendingProcessSearch !== null)
    assert.equal(await cdp.evaluate(`new URL(location.href).searchParams.get("find")`), "cpu_cores>1")
    ndjson(pendingProcessSearch, snapshotRecords())
    pendingProcessSearch = null

    await cdp.send("Page.navigate", { url: `${origin}/?at=${AT}&view=pg.tables` })
    await cdp.waitFor(`document.querySelector('[data-testid="pg-tables-table"]')?.textContent.includes("relation_target_A") === true`, "relation target A", 15_000)
    assert.match(await cdp.evaluate(`document.querySelector('[data-testid="pg-tables-table"] [data-testid="table-status"]').textContent`), /Loaded 1 of 333/)
    await cdp.evaluate(`document.querySelector('nav.lensbar .lens-tabs button:nth-child(2)').click()`)
    await waitForRequests(() => pendingRelationFailure !== null)
    await cdp.waitFor(`document.querySelector('[data-testid="table-paging"] button')?.textContent === "…"`, "relation target B loading", 15_000)
    const loadingRelation = await cdp.evaluate(`(() => {
      const table = document.querySelector('[data-testid="pg-tables-table"]')
      return { rows: table.querySelectorAll('.entity-row').length, status: table.querySelector('[data-testid="table-status"]').textContent, text: table.textContent }
    })()`)
    assert.equal(loadingRelation.rows, 0)
    assert.doesNotMatch(loadingRelation.text, /relation_target_A/)
    assert.doesNotMatch(loadingRelation.status, /333/)
    assert.match(loadingRelation.status, /Loading rows/)
    brokenNdjson(pendingRelationFailure)
    pendingRelationFailure = null
    await cdp.waitFor(`document.querySelector('[data-testid="table-paging"] button')?.textContent === "↻"`, "relation target B error", 15_000)
    const failedRelation = await cdp.evaluate(`(() => {
      const table = document.querySelector('[data-testid="pg-tables-table"]')
      return { rows: table.querySelectorAll('.entity-row').length, status: table.querySelector('[data-testid="table-status"]').textContent, text: table.textContent }
    })()`)
    assert.equal(failedRelation.rows, 0)
    assert.doesNotMatch(failedRelation.text, /relation_target_A/)
    assert.doesNotMatch(failedRelation.status, /333/)
    assert.match(failedRelation.status, /Could not load rows/)
    assert.equal(await cdp.evaluate(`document.querySelector('[data-testid="pg-tables-table"] [role="alert"]') !== null`), true)
    await cdp.evaluate(`document.querySelector('[data-testid="table-paging"] button').click()`)
    await cdp.waitFor(`document.querySelector('[data-testid="pg-tables-table"]')?.textContent.includes("relation_target_B") === true`, "relation target B retry", 15_000)
    assert.match(await cdp.evaluate(`document.querySelector('[data-testid="pg-tables-table"] [data-testid="table-status"]').textContent`), /Loaded 1 of 444/)

    assert.equal(statementAttempts, 2)
    assert.equal(relationAttempts, 2)
    assert.deepEqual(page.errors.filter((message) => !message.includes("kronika: snapshot at the cursor failed") && !message.includes("kronika: snapshot page failed")), [])
    assert.deepEqual(page.external, [])
  } finally {
    socket?.close()
    await stopBrowser(browser)
    await new Promise((resolve) => server.close(resolve))
    await removeBrowserProfile(profile)
  }
})
