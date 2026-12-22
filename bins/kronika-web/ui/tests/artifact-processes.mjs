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
  browserDebugPort,
  browserIsAuthenticated,
  cdpSession,
  delay,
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
  answerSnapshotNeighbor,
  instanceMetadataRecords,
  processHistoryRecords,
  processReviewTimelineRecords,
  processSnapshotRecordsAt,
  snapshotRecords,
  timelineRecords,
} from "./artifact-records.mjs"
import { processSummaryRecords } from "./artifact-system-records.mjs"

test("the first Process table does not wait for lanes, summary, or enrichment", { timeout: 60_000 }, async () => {
  const html = gunzipSync(await readFile(ARTIFACT))
  const requests = []
  const authState = { valid: true }
  const held = { companion: null, label: null, lanes: null, page: null, summary: null }
  const requested = {}
  const waitForRequest = (name) => new Promise((resolve) => { requested[name] = resolve })
  const companionRequest = waitForRequest("companion")
  const labelRequest = waitForRequest("label")
  const lanesRequest = waitForRequest("lanes")
  const pageRequest = waitForRequest("page")
  const summaryRequest = waitForRequest("summary")
  const abortedCompanionAt = []
  const processPageRequests = (at) => requests.filter(({ path, query }) => {
    const params = new URLSearchParams(query)
    return path.includes("/snapshot") && params.get("at") === String(at)
      && params.getAll("section").length === 1 && params.get("section") === "os_process"
      && params.has("page_size")
  })
  const companionRequests = (at) => requests.filter(({ path, query }) => {
    const params = new URLSearchParams(query)
    const sections = params.getAll("section")
    return path.includes("/snapshot") && params.get("at") === String(at)
      && sections.includes("instance_metadata") && !sections.includes("os_process")
  })
  const baseRecords = timelineRecords(HOUR, true).map((record) => record.record === "lane_context"
    ? { ...record, postgresql_processes_shared: true }
    : record.record !== "finished_segment"
    ? record
    : {
        ...record,
        sections: [...record.sections, {
          logical_name: "os_meminfo", physical_name: "os_meminfo", type_id: "1104001",
          implementation: "linux", source_family: "system", rows: "1", bytes: "128",
        }],
      })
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
      held.label = response
      requested.label()
      return
    }
    if (url.pathname === "/api/hour") {
      if (url.searchParams.get("part") === "base") return ndjson(response, baseRecords)
      if (url.searchParams.get("part") === "lanes") {
        held.lanes = response
        requested.lanes()
        return
      }
      if (url.searchParams.get("section") === "os_process_summary") {
        held.summary = response
        requested.summary()
        return
      }
      return ndjson(response, baseRecords)
    }
    if (url.pathname === `/api/segments/${SEGMENT}/snapshot`) {
      const sections = url.searchParams.getAll("section")
      if (sections.length === 1 && sections[0] === "os_process" && url.searchParams.has("page_size")) {
        held.page = response
        requested.page()
        return
      }
      if (sections.includes("instance_metadata") && !sections.includes("os_process")) {
        response.once("close", () => {
          if (!response.writableEnded) abortedCompanionAt.push(url.searchParams.get("at"))
        })
        held.companion = response
        requested.companion()
        return
      }
      return ndjson(response, snapshotRecords())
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
    await cdp.send("Emulation.setDeviceMetricsOverride", { deviceScaleFactor: 1, height: 900, mobile: false, width: 800 })
    await cdp.send("Network.setCookie", {
      name: "kronika_session",
      url: origin,
      value: SESSION_COOKIE.slice(SESSION_COOKIE.indexOf("=") + 1),
    })
    await cdp.send("Page.navigate", { url: `${origin}/?at=${AT}&lens=disk` })

    await pageRequest
    await companionRequest
    assert.equal(requests.filter(({ path }) => path === "/api/instance-label").length, 0)
    assert.equal(requests.some(({ path, query }) => path === "/api/hour" && new URLSearchParams(query).get("part") === "lanes"), false)
    assert.equal(requests.some(({ path, query }) => path === "/api/hour" && new URLSearchParams(query).get("section") === "os_process_summary"), false)

    ndjson(held.page, snapshotRecords())
    held.page = null
    await cdp.waitFor(`document.querySelectorAll('[data-testid="process-table"] .entity-row').length > 10`, "the first Process table", 15_000)
    await labelRequest
    await lanesRequest
    await summaryRequest
    const beforeLabel = await cdp.evaluate(`(() => {
      const rect = (node) => { const value = node.getBoundingClientRect(); return { bottom: value.bottom, height: value.height, left: value.left, right: value.right, top: value.top, width: value.width } }
      return {
        at: new URL(location.href).searchParams.get("at"),
        heading: document.querySelector(".topbar h1").textContent,
        rows: document.querySelectorAll('[data-testid="process-table"] .entity-row').length,
        table: rect(document.querySelector('[data-testid="process-table"]')),
        topbar: rect(document.querySelector(".topbar")),
      }
    })()`)
    assert.equal(beforeLabel.heading, "KRONIKA")
    assert.equal(beforeLabel.at, String(AT))
    assert.ok(beforeLabel.rows > 10, JSON.stringify(beforeLabel))
    held.label.writeHead(200, { "Content-Type": "application/json" })
    held.label.end('{"database":"artifact_db"}')
    held.label = null
    await cdp.waitFor(`document.querySelector('.topbar h1')?.textContent === "KRONIKA — artifact_db"`, "the deferred instance label")
    const afterLabel = await cdp.evaluate(`(() => {
      const rect = (node) => { const value = node.getBoundingClientRect(); return { bottom: value.bottom, height: value.height, left: value.left, right: value.right, top: value.top, width: value.width } }
      return {
        at: new URL(location.href).searchParams.get("at"),
        table: rect(document.querySelector('[data-testid="process-table"]')),
        topbar: rect(document.querySelector(".topbar")),
      }
    })()`)
    assert.equal(afterLabel.at, beforeLabel.at)
    for (const key of ["bottom", "height", "left", "right", "top", "width"]) {
      assert.ok(Math.abs(afterLabel.table[key] - beforeLabel.table[key]) <= .5, `${key}: ${JSON.stringify({ beforeLabel, afterLabel })}`)
      assert.ok(Math.abs(afterLabel.topbar[key] - beforeLabel.topbar[key]) <= .5, `${key}: ${JSON.stringify({ beforeLabel, afterLabel })}`)
    }
    assert.equal(requests.filter(({ path }) => path === "/api/instance-label").length, 1)
    const firstScreen = await cdp.evaluate(`(() => ({
      at: new URL(location.href).searchParams.get("at"),
      rows: document.querySelectorAll('[data-testid="process-table"] .entity-row').length,
      summary: document.querySelector('[data-testid="process-summary-status"]')?.textContent ?? "",
      wholeSkeleton: document.querySelector('[data-testid="hour-skeleton"]') !== null,
    }))()`)
    assert.equal(firstScreen.at, String(AT))
    assert.ok(firstScreen.rows > 10, JSON.stringify(firstScreen))
    assert.equal(firstScreen.wholeSkeleton, false, JSON.stringify(firstScreen))
    assert.match(firstScreen.summary, /Loading/)
    assert.ok(Math.abs(await cdp.evaluate(`document.querySelector('.timeline-preview').getBoundingClientRect().height`) - 196) <= .5)

    const snapshotRequests = requests.filter(({ path }) => path.includes("/snapshot"))
    assert.equal(snapshotRequests.some(({ query }) => new URLSearchParams(query).getAll("section").includes("os_meminfo")), false)
    assert.equal(snapshotRequests.some(({ query }) => {
      const queryParams = new URLSearchParams(query)
      return queryParams.getAll("section").length === 1
        && queryParams.get("section") === "instance_metadata"
        && queryParams.getAll("field").includes("postgresql_interval_seconds")
    }), false)

    await cdp.evaluate(`([...document.querySelectorAll('.source-tabs button')].find((button) => button.textContent === "Events")).click()`)
    await cdp.waitFor(`document.querySelector('[data-testid="events-console"]') !== null`, "Events while Process summary is pending")
    await delay(100)
    await cdp.evaluate(`document.querySelector('[data-testid="process-tab"]').click()`)
    await waitForRequests(() => requests.filter(({ path, query }) => {
      const params = new URLSearchParams(query)
      return path.includes("/snapshot") && params.getAll("section").length === 1
        && params.get("section") === "os_process" && params.has("page_size")
    }).length === 2)
    await delay(100)
    assert.equal(requests.filter(({ path, query }) => path === "/api/hour" && new URLSearchParams(query).get("section") === "os_process_summary").length, 1)
    ndjson(held.page, snapshotRecords())
    held.page = null
    await waitForRequests(() => requests.filter(({ path, query }) => path === "/api/hour" && new URLSearchParams(query).get("section") === "os_process_summary").length === 2)

    ndjson(held.companion, snapshotRecords())
    held.companion = null
    ndjson(held.lanes, [
      { record: "lane_context", segment_id: SEGMENT, postgresql_interval_seconds: "30", postgresql_processes_shared: true, environment: 0 },
      { record: "lane", segment_id: SEGMENT, lane: "io_stall", ts: String(AT), value: 12 },
    ])
    held.lanes = null
    ndjson(held.summary, processSummaryRecords(HOUR, 3, 80))
    held.summary = null
    await cdp.waitFor(`document.querySelector('.lane-select[aria-pressed="true"]')?.getAttribute("aria-label")?.includes("I/O PSI") === true`, "the pending Disk lane selection")
    await cdp.waitFor(`document.querySelector('[data-testid="process-summary-status"]') === null`, "the Process summary")
    assert.equal(await cdp.evaluate(`new URL(location.href).searchParams.get("at")`), String(AT))
    assert.equal(requests.filter(({ path, query }) => path === "/api/hour" && new URLSearchParams(query).get("section") === "os_process_summary").length, 2)

    await cdp.evaluate(`document.querySelector('[data-testid="hour-picker-trigger"]').click()`)
    await cdp.waitFor(`document.querySelector('[data-testid="hour-cell"][aria-pressed="true"]') !== null`, "the current hour option")
    await cdp.evaluate(`document.querySelector('[data-testid="hour-cell"][aria-pressed="true"]').click()`)
    await cdp.waitFor(`document.querySelector('button[title="Refresh"]')?.disabled === false`, "the advancing refresh action")
    await cdp.evaluate(`document.querySelector('button[title="Refresh"]').click()`)
    await waitForRequests(() => processPageRequests(AFTER_AT).length === 1 && companionRequests(AFTER_AT).length === 1)
    const refreshedPage = held.page
    const refreshedCompanion = held.companion
    assert.notEqual(refreshedPage, null)
    assert.notEqual(refreshedCompanion, null)
    ndjson(refreshedPage, snapshotRecords().filter((record) => record.layout?.logical_name === "os_process" || record.type_id === "1100001"))
    held.page = null
    await cdp.waitFor(`new URL(location.href).searchParams.get("at") === "${AFTER_AT}"`, "the advanced cursor")
    await cdp.waitFor(`document.querySelectorAll('[data-testid="process-table"] .entity-row').length > 10`, "the refreshed Process page")
    await cdp.waitFor(`![...document.querySelectorAll('[data-testid="process-table"] .entity-row span')].some((node) => node.textContent.trim() === "PG")`, "the page before its companion")
    await delay(400)
    assert.equal(processPageRequests(AFTER_AT).length, 1)
    assert.equal(companionRequests(AFTER_AT).length, 1)
    assert.equal(abortedCompanionAt.includes(String(AFTER_AT)), false)
    ndjson(refreshedCompanion, snapshotRecords()
      .filter((record) => record.layout?.logical_name === "pg_stat_activity" || record.type_id === "1001004")
      .map((record) => record.type_id === "1001004"
        ? { ...record, values: record.values.map((value, index) => index === 1 ? 2_686_800 : value) }
        : record))
    held.companion = null
    await cdp.waitFor(`[...document.querySelectorAll('[data-testid="process-table"] .entity-row span')].some((node) => node.textContent.trim() === "PG")`, "the late Process companion merge")
    assert.equal(processPageRequests(AFTER_AT).length, 1)
    assert.equal(companionRequests(AFTER_AT).length, 1)
    assert.equal(abortedCompanionAt.includes(String(AFTER_AT)), false)

    await cdp.evaluate(`document.querySelector('[data-testid="lens-tree"]').click()`)
    await cdp.waitFor(`document.querySelector('[data-testid="lens-tree"]')?.getAttribute("aria-pressed") === "true"`, "the Process Tree lens")
    await waitForRequests(() => requests.some(({ path, query }) => {
      if (!path.includes("/snapshot")) return false
      const sections = new URLSearchParams(query).getAll("section")
      return sections.includes("os_process") && sections.includes("os_meminfo")
    }))
    const treeRequest = requests.findLast(({ path, query }) => {
      if (!path.includes("/snapshot")) return false
      const sections = new URLSearchParams(query).getAll("section")
      return sections.includes("os_process") && sections.includes("os_meminfo")
    })
    assert.notEqual(treeRequest, undefined)
    const treeQuery = new URLSearchParams(treeRequest.query)
    assert.equal(treeQuery.getAll("section").includes("instance_metadata"), true)
    assert.deepEqual(treeQuery.getAll("field"), [])
    assert.equal(await cdp.evaluate(`new URL(location.href).searchParams.get("at")`), String(AFTER_AT))
    assert.equal(requests.filter(({ path }) => path === "/api/instance-label").length, 1)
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

test("held current Process and Vacuum views stay locally busy before successful empty results", { timeout: 60_000 }, async () => {
  const html = gunzipSync(await readFile(ARTIFACT))
  const authState = { valid: true }
  const timeline = processReviewTimelineRecords()
  let pendingTree = null
  let pendingVacuum = null
  let releaseTreeRequest
  let releaseVacuumRequest
  const treeRequest = new Promise((resolve) => { releaseTreeRequest = resolve })
  const vacuumRequest = new Promise((resolve) => { releaseVacuumRequest = resolve })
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
    if (url.pathname === "/api/hour") {
      if (url.searchParams.get("section") === "os_process_summary") return ndjson(response, processSummaryRecords(HOUR, 3, 0))
      if (url.searchParams.getAll("section").length === 1 && url.searchParams.get("section") === "pg_stat_progress_vacuum") {
        pendingVacuum = response
        releaseVacuumRequest()
        return
      }
      return ndjson(response, timeline)
    }
    if (url.pathname === `/api/segments/${SEGMENT}/snapshot`) {
      const sections = url.searchParams.getAll("section")
      if (sections.includes("os_process") && !url.searchParams.has("page_size") && pendingTree === null) {
        pendingTree = response
        releaseTreeRequest()
        return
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
  if (address === null || typeof address === "string") throw new Error("held Process view server has no TCP address")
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
    await cdp.send("Emulation.setDeviceMetricsOverride", { deviceScaleFactor: 1, height: 900, mobile: false, width: 800 })
    await cdp.send("Network.setCookie", { name: "kronika_session", url: origin, value: SESSION_COOKIE.slice(SESSION_COOKIE.indexOf("=") + 1) })
    await cdp.send("Page.navigate", { url: `${origin}/?at=${AT}&lens=tree` })
    await treeRequest
    await cdp.waitFor(`document.querySelector('[data-testid="process-table"] [data-testid="table-skeleton"]') !== null`, "the local Process loading rows", 15_000)
    await cdp.evaluate(`document.querySelector('[data-testid="locale-ru"]').click()`)
    await cdp.waitFor(`document.documentElement.lang === "ru"`, "the Russian loading label")
    const geometry = () => cdp.evaluate(`(() => {
      const table = document.querySelector('[data-testid="process-table"]')
      const scroll = table.querySelector('.entity-scroll')
      const head = table.querySelector('.entity-head')
      const rect = (node) => { const box = node.getBoundingClientRect(); return { bottom: box.bottom, height: box.height, left: box.left, right: box.right, top: box.top, width: box.width } }
      return { head: rect(head), scroll: rect(scroll), table: rect(table) }
    })()`)
    const pending = await cdp.evaluate(`(() => {
      const table = document.querySelector('[data-testid="process-table"]')
      const scroll = table.querySelector('.entity-scroll')
      const live = table.querySelector('[role="status"][aria-live="polite"]')
      return {
        busy: table.getAttribute('aria-busy'),
        empty: table.textContent.includes('На выбранный момент нет данных о процессах'),
        live: live?.textContent ?? '',
        progress: live?.querySelector('progress') !== null,
        rows: table.querySelectorAll('.entity-row').length,
        scrollBusy: scroll.getAttribute('aria-busy'),
        skeleton: table.querySelector('[data-testid="table-skeleton"]') !== null,
      }
    })()`)
    assert.deepEqual(pending, {
      busy: "false",
      empty: false,
      live: "Загружаем строки…",
      progress: true,
      rows: 0,
      scrollBusy: "true",
      skeleton: true,
    })
    const before = await geometry()
    const response = pendingTree
    pendingTree = null
    ndjson(response, [])
    await cdp.waitFor(`document.querySelector('[data-testid="process-table"]')?.textContent.includes('На выбранный момент нет данных о процессах') === true`, "the successful empty Process result", 15_000)
    await settleLayout(cdp)
    const ready = await cdp.evaluate(`(() => {
      const table = document.querySelector('[data-testid="process-table"]')
      const scroll = table.querySelector('.entity-scroll')
      return {
        busy: table.getAttribute('aria-busy'),
        empty: table.textContent.includes('На выбранный момент нет данных о процессах'),
        live: table.querySelector('[role="status"][aria-live="polite"]') !== null,
        progress: table.querySelector('progress') !== null,
        scrollBusy: scroll.getAttribute('aria-busy'),
        skeleton: table.querySelector('[data-testid="table-skeleton"]') !== null,
      }
    })()`)
    assert.deepEqual(ready, {
      busy: "false",
      empty: true,
      live: false,
      progress: false,
      scrollBusy: "false",
      skeleton: false,
    })
    const after = await geometry()
    for (const part of ["head", "scroll", "table"]) {
      for (const edge of ["bottom", "height", "left", "right", "top", "width"]) {
        assert.ok(Math.abs(after[part][edge] - before[part][edge]) <= 1, `${part}.${edge}: ${JSON.stringify({ after, before })}`)
      }
    }
    await cdp.send("Page.navigate", { url: `${origin}/?at=${AT}&view=pg.vacuum` })
    await vacuumRequest
    await cdp.waitFor(`document.querySelector('[data-testid="pg-vacuum-table"] .entity-scroll')?.getAttribute('aria-busy') === 'true'`, "the local Vacuum loading state", 15_000)
    const vacuumBefore = await cdp.evaluate(`(() => {
      const table = document.querySelector('[data-testid="pg-vacuum-table"]')
      const scroll = table.querySelector('.entity-scroll')
      const head = table.querySelector('.entity-head')
      const rect = (node) => { const box = node.getBoundingClientRect(); return { bottom: box.bottom, height: box.height, left: box.left, right: box.right, top: box.top, width: box.width } }
      window.__heldVacuumTable = table
      window.__heldVacuumScroll = scroll
      return {
        contentSized: table.parentElement.dataset.contentSized,
        empty: table.textContent.includes('Нет записанных данных о ходе VACUUM.'),
        geometry: { head: rect(head), scroll: rect(scroll), table: rect(table) },
        live: table.querySelector('[role="status"][aria-live="polite"]')?.textContent ?? '',
        progress: table.querySelector('[role="status"][aria-live="polite"] progress') !== null,
        scrollBusy: scroll.getAttribute('aria-busy'),
      }
    })()`)
    assert.deepEqual({ ...vacuumBefore, geometry: undefined }, {
      contentSized: "true",
      empty: false,
      geometry: undefined,
      live: "Загружаем строки…",
      progress: true,
      scrollBusy: "true",
    })
    ndjson(pendingVacuum, [])
    pendingVacuum = null
    await cdp.waitFor(`document.querySelector('[data-testid="pg-vacuum-table"]')?.textContent.includes('Нет записанных данных о ходе VACUUM.') === true`, "the successful empty Vacuum result", 15_000)
    await settleLayout(cdp)
    const vacuumAfter = await cdp.evaluate(`(() => {
      const table = document.querySelector('[data-testid="pg-vacuum-table"]')
      const scroll = table.querySelector('.entity-scroll')
      const head = table.querySelector('.entity-head')
      const rect = (node) => { const box = node.getBoundingClientRect(); return { bottom: box.bottom, height: box.height, left: box.left, right: box.right, top: box.top, width: box.width } }
      return {
        contentSized: table.parentElement.dataset.contentSized,
        empty: table.textContent.includes('Нет записанных данных о ходе VACUUM.'),
        geometry: { head: rect(head), scroll: rect(scroll), table: rect(table) },
        sameNodes: window.__heldVacuumTable === table && window.__heldVacuumScroll === scroll,
        scrollBusy: scroll.getAttribute('aria-busy'),
      }
    })()`)
    assert.deepEqual({ ...vacuumAfter, geometry: undefined }, {
      contentSized: "true",
      empty: true,
      geometry: undefined,
      sameNodes: true,
      scrollBusy: "false",
    })
    for (const edge of ["bottom", "height", "left", "right", "top", "width"]) {
      assert.ok(Math.abs(vacuumAfter.geometry.head[edge] - vacuumBefore.geometry.head[edge]) <= 1, `head.${edge}: ${JSON.stringify({ vacuumAfter, vacuumBefore })}`)
    }
    for (const part of ["scroll", "table"]) {
      for (const edge of ["left", "right", "top", "width"]) {
        assert.ok(Math.abs(vacuumAfter.geometry[part][edge] - vacuumBefore.geometry[part][edge]) <= 1, `${part}.${edge}: ${JSON.stringify({ vacuumAfter, vacuumBefore })}`)
      }
      for (const edge of ["bottom", "height"]) {
        assert.ok(vacuumAfter.geometry[part][edge] >= vacuumBefore.geometry[part][edge] - 1, `${part}.${edge} grows for the settled empty content: ${JSON.stringify({ vacuumAfter, vacuumBefore })}`)
      }
    }
    assert.ok(Math.abs(vacuumAfter.geometry.scroll.bottom - vacuumAfter.geometry.table.bottom) <= 1, `settled empty content remains inside the table: ${JSON.stringify(vacuumAfter)}`)
    assert.deepEqual(page.errors, [])
    assert.deepEqual(page.external, [])
    process.stdout.write(`${JSON.stringify({ heldProcessTable: { after, before }, heldVacuumTable: { after: vacuumAfter, before: vacuumBefore } }, null, 2)}\n`)
  } finally {
    pendingVacuum?.destroy()
    pendingTree?.destroy()
    socket?.close()
    await stopBrowser(browser)
    await new Promise((resolve) => server.close(resolve))
    await removeBrowserProfile(profile)
  }
})

test("the Process Inspector plot keeps its DOM while the shared cursor request settles", { timeout: 90_000 }, async () => {
  const html = gunzipSync(await readFile(ARTIFACT))
  const authState = { valid: true }
  const timeline = processReviewTimelineRecords()
  const heldCompanions = []
  const heldPages = []
  const historyRequests = []
  let holdCursorPages = false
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
    if (url.pathname === "/api/hour") {
      const section = url.searchParams.get("section")
      if (section === "os_process_summary") return ndjson(response, processSummaryRecords(HOUR, 3, 80))
      if (section === "os_process" && url.searchParams.has("where.pid")) {
        historyRequests.push(url.search)
        return ndjson(response, processHistoryRecords(url))
      }
      return ndjson(response, timeline)
    }
    if (url.pathname === `/api/segments/${SEGMENT}/snapshot`) {
      const at = Number(url.searchParams.get("at") ?? AT)
      const sections = url.searchParams.getAll("section")
      if (sections.length === 1 && sections[0] === "os_process" && url.searchParams.has("page_size")) {
        if (holdCursorPages) {
          heldPages.push({ at, response })
          return
        }
        return ndjson(response, processSnapshotRecordsAt(at))
      }
      if (holdCursorPages) {
        heldCompanions.push({ at, response })
        return
      }
      return ndjson(response, instanceMetadataRecords(at))
    }
    response.writeHead(404)
    response.end()
  })
  await new Promise((resolve, reject) => {
    server.once("error", reject)
    server.listen(0, "127.0.0.1", resolve)
  })
  const address = server.address()
  if (address === null || typeof address === "string") throw new Error("stable Inspector server has no TCP address")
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
    await cdp.send("Page.navigate", { url: `${origin}/?at=${AT}&lens=cpu` })
    await cdp.waitFor(`document.querySelectorAll('[data-testid="process-table"] .entity-row').length > 10`, "the initial Process snapshot", 15_000)
    await cdp.evaluate(`document.querySelector('[data-testid="locale-en"]').click()`)
    await cdp.waitFor(`document.documentElement.lang === "en"`, "the English Inspector labels")
    await cdp.evaluate(`document.querySelector('[data-testid="process-table"] .entity-row').click()`)
    await cdp.waitFor(`document.querySelector('[data-testid="inspector"][data-panel="detail"]') !== null`, "the Process Detail Inspector")
    await cdp.evaluate(`([...document.querySelectorAll('.inspector-tabs [role="tab"]')].find((button) => button.textContent === 'Chart')).click()`)
    await cdp.waitFor(`document.querySelector('[data-testid="inspector-chart"] [data-testid="process-history"] .uplot-host canvas') !== null && document.querySelector('[data-testid="inspector-chart"] [data-testid="series-status"]') === null`, "the settled Process history plot", 15_000)
    await cdp.evaluate(`document.querySelector('[data-testid="process-history-metric-stime"]').click()`)
    await cdp.waitFor(`document.querySelector('[data-testid="process-history-metric-stime"]')?.getAttribute('aria-pressed') === 'true' && document.querySelector('[data-testid="inspector-chart"] [data-testid="series-status"]') === null`, "the selected system-time series")
    await settleLayout(cdp)
    const hoverPoint = await cdp.evaluate(`(() => {
      const box = document.querySelector('[data-testid="process-history"] .u-over').getBoundingClientRect()
      return { x: box.left + box.width * .55, y: box.top + box.height * .5 }
    })()`)
    await cdp.send("Input.dispatchMouseEvent", { type: "mouseMoved", ...hoverPoint })
    await cdp.waitFor(`document.querySelector('[data-testid="process-history"] [data-testid="chart-hover-readout"]') !== null`, "the Process history hover readout")
    const baseline = await cdp.evaluate(`(() => {
      const figure = document.querySelector('[data-testid="process-history"] .uplot-figure')
      const host = figure.querySelector('.uplot-host')
      const plot = host.querySelector('.uplot')
      const over = host.querySelector('.u-over')
      const canvases = [...host.querySelectorAll('canvas')]
      const tooltip = figure.querySelector('[data-testid="chart-hover-readout"]')
      const observerTarget = document.querySelector('[data-testid="inspector-chart"]')
      const rect = (node) => { const box = node.getBoundingClientRect(); return { bottom: box.bottom, height: box.height, left: box.left, right: box.right, top: box.top, width: box.width } }
      const tracked = { blankFrames: 0, canvases, figure, host, observer: null, over, plot, removed: 0, running: true, tooltip }
      tracked.observer = new MutationObserver((records) => {
        for (const record of records) for (const node of record.removedNodes) {
          if (node === host || node === plot || node === tooltip || canvases.includes(node)
            || node.nodeType === Node.ELEMENT_NODE && (node.contains(host) || node.contains(plot) || node.contains(tooltip) || canvases.some((canvas) => node.contains(canvas)))) tracked.removed += 1
        }
      })
      tracked.observer.observe(observerTarget, { childList: true, subtree: true })
      const watch = () => {
        if (!tracked.running) return
        const currentCanvases = [...tracked.host.querySelectorAll('canvas')]
        if (!tracked.figure.isConnected || !tracked.host.isConnected || !tracked.plot.isConnected || !tracked.over.isConnected
          || currentCanvases.length !== tracked.canvases.length || tracked.canvases.some((canvas, index) => !canvas.isConnected || currentCanvases[index] !== canvas || canvas.getBoundingClientRect().width < 1 || canvas.getBoundingClientRect().height < 1)) tracked.blankFrames += 1
        requestAnimationFrame(watch)
      }
      requestAnimationFrame(watch)
      window.__stableProcessChart = tracked
      return {
        ariaLabel: host.getAttribute('aria-label'),
        boxes: { figure: rect(figure), host: rect(host), over: rect(over), plot: rect(plot), canvases: canvases.map(rect) },
        canvasCount: canvases.length,
        hovered: figure.dataset.hoveredTimestamp,
        metric: document.querySelector('[data-testid="process-history"] [aria-pressed="true"]')?.dataset.testid,
        navigationCount: figure.dataset.navigationCount,
        row: new URL(location.href).searchParams.get('row'),
        selected: figure.dataset.selectedTimestamp,
        summaryShape: figure.querySelector('.chart-summary')?.textContent.match(/\\d+ samples, \\d+ explicit nulls/)?.[0] ?? null,
        summaryText: figure.querySelector('.chart-summary')?.textContent ?? null,
        tooltipText: tooltip.textContent,
      }
    })()`)
    assert.ok(baseline.canvasCount > 0, JSON.stringify(baseline))
    assert.equal(baseline.metric, "process-history-metric-stime")
    assert.notEqual(baseline.row, null)
    assert.equal(baseline.selected, String(AT))

    const currentChart = () => cdp.evaluate(`new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => {
      const tracked = window.__stableProcessChart
      const figure = document.querySelector('[data-testid="process-history"] .uplot-figure')
      const host = figure?.querySelector('.uplot-host') ?? null
      const plot = host?.querySelector('.uplot') ?? null
      const over = host?.querySelector('.u-over') ?? null
      const canvases = host === null ? [] : [...host.querySelectorAll('canvas')]
      const tooltip = figure?.querySelector('[data-testid="chart-hover-readout"]') ?? null
      const rect = (node) => { const box = node.getBoundingClientRect(); return { bottom: box.bottom, height: box.height, left: box.left, right: box.right, top: box.top, width: box.width } }
      resolve({
        ariaLabel: host?.getAttribute('aria-label') ?? null,
        blankFrames: tracked.blankFrames,
        boxes: figure === null || host === null || plot === null || over === null ? null : { figure: rect(figure), host: rect(host), over: rect(over), plot: rect(plot), canvases: canvases.map(rect) },
        fallback: document.querySelector('[data-testid="inspector-chart"] [data-testid="timeline-metric-select"]') !== null,
        identity: figure === tracked.figure && host === tracked.host && plot === tracked.plot && over === tracked.over
          && tooltip === tracked.tooltip && canvases.length === tracked.canvases.length && tracked.canvases.every((canvas, index) => canvases[index] === canvas),
        hovered: figure?.dataset.hoveredTimestamp ?? null,
        metric: document.querySelector('[data-testid="process-history"] [aria-pressed="true"]')?.dataset.testid ?? null,
        navigationCount: figure?.dataset.navigationCount ?? null,
        removed: tracked.removed,
        row: new URL(location.href).searchParams.get('row'),
        selected: figure?.dataset.selectedTimestamp ?? null,
        summaryShape: figure?.querySelector('.chart-summary')?.textContent.match(/\\d+ samples, \\d+ explicit nulls/)?.[0] ?? null,
        summaryText: figure?.querySelector('.chart-summary')?.textContent ?? null,
        tooltipConnected: tracked.tooltip?.isConnected === true,
        tooltipText: tooltip?.textContent ?? null,
      })
    })))`)
    const assertStable = async (target, stage, changedUnit = null) => {
      const current = await currentChart()
      assert.equal(current.identity, true, `${stage} identity: ${JSON.stringify(current)}`)
      assert.equal(current.removed, 0, `${stage} removals: ${JSON.stringify(current)}`)
      assert.equal(current.blankFrames, 0, `${stage} blank frames: ${JSON.stringify(current)}`)
      assert.equal(current.fallback, false, `${stage} fallback: ${JSON.stringify(current)}`)
      assert.equal(current.hovered, baseline.hovered, `${stage} hover timestamp`)
      assert.equal(current.metric, baseline.metric, `${stage} metric`)
      assert.equal(current.navigationCount, baseline.navigationCount, `${stage} timestamps`)
      assert.equal(current.row, baseline.row, `${stage} row`)
      assert.equal(current.selected, String(target), `${stage} selected timestamp`)
      assert.equal(current.summaryShape, baseline.summaryShape, `${stage} samples and nulls`)
      assert.equal(current.tooltipConnected, true, `${stage} hover node`)
      if (changedUnit === null) assert.equal(current.tooltipText, baseline.tooltipText, `${stage} hover text`)
      else {
        assert.match(current.ariaLabel, new RegExp(changedUnit.replace("/", "\\/")), `${stage} image label`)
        assert.match(current.tooltipText, new RegExp(changedUnit.replace("/", "\\/")), `${stage} hover unit`)
        assert.doesNotMatch(current.tooltipText, /—/, `${stage} preserved hover sample`)
        assert.notEqual(current.tooltipText, baseline.tooltipText, `${stage} converted value`)
      }
      assert.notEqual(current.boxes, null, `${stage} boxes`)
      for (const part of ["figure", "host", "over", "plot"]) {
        for (const edge of ["bottom", "height", "left", "right", "top", "width"]) {
          assert.ok(Math.abs(current.boxes[part][edge] - baseline.boxes[part][edge]) <= .75, `${stage} ${part}.${edge}: ${JSON.stringify({ baseline, current })}`)
        }
      }
      assert.equal(current.boxes.canvases.length, baseline.boxes.canvases.length, `${stage} canvases`)
      current.boxes.canvases.forEach((box, index) => {
        for (const edge of ["bottom", "height", "left", "right", "top", "width"]) {
          assert.ok(Math.abs(box[edge] - baseline.boxes.canvases[index][edge]) <= .75, `${stage} canvas ${index}.${edge}: ${JSON.stringify({ baseline, current })}`)
        }
      })
    }
    const moveCursor = async (key, target, leaveCompanionPending = false, ticksPerSecond = 100) => {
      const existingCompanions = heldCompanions.length
      const existing = heldPages.length
      await cdp.evaluate(`window.dispatchEvent(new KeyboardEvent("keydown", { bubbles: true, cancelable: true, key: ${JSON.stringify(key)} }))`)
      await cdp.waitFor(`new URL(location.href).searchParams.get("at") === "${target}"`, `the ${target} cursor address`)
      await waitForRequests(() => heldPages.length > existing && heldPages.some((entry) => entry.at === target)
        && heldCompanions.length > existingCompanions && heldCompanions.some((entry) => entry.at === target))
      await cdp.waitFor(`document.querySelector('[data-testid="process-table"] .entity-scroll')?.getAttribute('aria-busy') === 'true'`, `the ${target} Process pending state`)
      assert.equal(await cdp.evaluate(`document.querySelector('[data-testid="process-table"]')?.textContent.includes('No process data at the selected time') === false`), true)
      await assertStable(target, `${target} pending`)
      const held = heldPages.find((entry, index) => index >= existing && entry.at === target)
      assert.notEqual(held, undefined)
      ndjson(held.response, processSnapshotRecordsAt(target))
      await cdp.waitFor(`document.querySelector('[data-testid="process-table"] .entity-scroll')?.getAttribute('aria-busy') === 'false' && document.querySelectorAll('[data-testid="process-table"] .entity-row').length > 10`, `the ${target} Process replacement`, 15_000)
      await assertStable(target, `${target} companion pending`)
      const companion = heldCompanions.find((entry, index) => index >= existingCompanions && entry.at === target)
      assert.notEqual(companion, undefined)
      if (leaveCompanionPending) return companion
      ndjson(companion.response, instanceMetadataRecords(target, ticksPerSecond))
      if (ticksPerSecond === null) {
        await cdp.waitFor(`document.querySelector('[data-testid="process-history"] .uplot-host')?.getAttribute('aria-label').includes('ticks/s') === true`, `the ${target} authoritative raw-tick unit`)
      }
      await delay(50)
      await settleLayout(cdp)
      await assertStable(target, `${target} ready`, ticksPerSecond === null ? "ticks/s" : null)
      return companion
    }
    holdCursorPages = true
    const staleCompanion = await moveCursor("ArrowLeft", BEFORE_AT, true)
    await moveCursor("ArrowRight", AT)
    await waitForRequests(() => staleCompanion.response.destroyed)
    await moveCursor("ArrowRight", AFTER_AT, false, null)
    const finalState = await currentChart()
    assert.equal(historyRequests.length, 1, JSON.stringify(historyRequests))
    assert.equal(finalState.removed, 0)
    assert.equal(finalState.blankFrames, 0)
    await cdp.evaluate(`(() => { window.__stableProcessChart.running = false; window.__stableProcessChart.observer.disconnect() })()`)
    assert.deepEqual(page.errors, [])
    assert.deepEqual(page.external, [])
    process.stdout.write(`${JSON.stringify({ stableProcessChart: { baseline, final: finalState } }, null, 2)}\n`)
  } finally {
    for (const held of heldCompanions) if (!held.response.writableEnded) held.response.destroy()
    for (const held of heldPages) if (!held.response.writableEnded) held.response.destroy()
    socket?.close()
    await stopBrowser(browser)
    await new Promise((resolve) => server.close(resolve))
    await removeBrowserProfile(profile)
  }
})
