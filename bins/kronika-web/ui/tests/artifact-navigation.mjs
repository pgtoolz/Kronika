import assert from "node:assert/strict"
import { mkdtemp, readFile, rm } from "node:fs/promises"
import { createServer } from "node:http"
import { tmpdir } from "node:os"
import { join } from "node:path"
import test from "node:test"
import { gunzipSync } from "node:zlib"
import {
  answerInstanceLabel,
  answerSession,
  ARTIFACT,
  assertBootstrapBeforeApi,
  AT,
  browserDebugPort,
  browserIsAuthenticated,
  cdpSession,
  clickCenter,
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
  submitLogin,
  trackPage,
  unauthorized,
  waitForRequests,
} from "./artifact-browser.mjs"
import {
  answerHeatmap,
  answerSnapshotNeighbor,
  layout,
  row,
  snapshotRecords,
  systemSnapshotRecords,
  timelineRecords,
} from "./artifact-records.mjs"
import { slowQueryEventRecords } from "./artifact-system-records.mjs"
import { settleLayout } from "./artifact-geometry.mjs"

test("the minified artifact restores and clears its opaque browser session", { timeout: 60_000 }, async () => {
  const html = gunzipSync(await readFile(ARTIFACT))
  const requests = []
  const responses = []
  const errors = []
  const external = []
  const authState = { valid: false }
  let rejectNextApi = false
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
    if (url.pathname === "/api/instance-label") return answerInstanceLabel(response)
    if (url.pathname.startsWith("/api/")) {
      if (rejectNextApi) {
        rejectNextApi = false
        unauthorized(response)
        return
      }
      if (!browserIsAuthenticated(request, authState)) {
        unauthorized(response)
        return
      }
    }
    if (url.pathname === "/api/hour") {
      ndjson(response, timelineRecords(Number(url.searchParams.get("from") ?? HOUR)))
      return
    }
    if (url.pathname === `/api/segments/${SEGMENT}/snapshot`) {
      ndjson(response, url.searchParams.getAll("section").includes("pg_stat_activity") ? snapshotRecords() : [])
      return
    }
    if (url.pathname === "/api/snapshot/neighbor") return answerSnapshotNeighbor(url, response)
    if (url.pathname === "/api/heatmap") return answerHeatmap(url, response)
    if (url.pathname === "/api/catalog") {
      ndjson(response, [])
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
  if (address === null || typeof address === "string") throw new Error("session test server has no TCP address")
  const origin = `http://127.0.0.1:${address.port}`
  const pageUrl = `${origin}/?at=${AT}&view=pg.activity`
  const profile = await mkdtemp(join(tmpdir(), "b-"))
  let browser = launchBrowser(profile)
  let socket
  try {
    let debugPort = await browserDebugPort(profile, browser)
    socket = await pageSocket(debugPort)
    let cdp = cdpSession(socket)
    trackPage(socket, origin, { errors, external, responses })
    await enablePage(cdp)

    let started = requests.length
    await cdp.send("Page.navigate", { url: pageUrl })
    await cdp.waitFor(`document.querySelector('[data-testid="login-card"]') !== null`, "initial login")
    assertBootstrapBeforeApi(requests.slice(started), false)
    await submitLogin(cdp)
    await cdp.waitFor(`document.querySelector('[data-testid="hour-picker-trigger"]') !== null`, "signed-in application")
    await cdp.waitFor(`document.querySelectorAll('[data-testid="pg-activity-table"] .entity-row').length === 1`, "initial API data")

    const storage = await cdp.evaluate(`(async () => ({
      cookie: document.cookie,
      indexedDatabases: (await indexedDB.databases()).map(({ name, version }) => ({ name, version })),
      local: Object.entries(localStorage),
      session: Object.entries(sessionStorage),
    }))()`)
    assert.equal(storage.cookie, "")
    assert.deepEqual(storage.indexedDatabases, [])
    assert.deepEqual(storage.session, [])
    const stored = JSON.stringify(storage)
    for (const secret of ["artifact", "wire", "Basic", SESSION_COOKIE, "YXJ0aWZhY3Q6d2lyZQ=="]) {
      assert.equal(stored.includes(secret), false, `browser storage contains ${secret}`)
    }

    started = requests.length
    await cdp.send("Page.reload")
    await waitForRequests(() => requests.slice(started).some(({ method, path }) => method === "GET" && path === "/auth/session"))
    await cdp.waitFor(`document.querySelectorAll('[data-testid="pg-activity-table"] .entity-row').length === 1`, "reload restoration")
    assertBootstrapBeforeApi(requests.slice(started), true)

    started = requests.length
    const created = await cdp.send("Target.createTarget", { url: "about:blank" })
    const tabSocket = await pageSocket(debugPort, created.targetId)
    const tab = cdpSession(tabSocket)
    trackPage(tabSocket, origin, { errors, external, responses })
    await enablePage(tab)
    await tab.send("Page.navigate", { url: pageUrl })
    await tab.waitFor(`document.querySelectorAll('[data-testid="pg-activity-table"] .entity-row').length === 1`, "new-tab restoration")
    assertBootstrapBeforeApi(requests.slice(started), true)
    await cdp.send("Target.closeTarget", { targetId: created.targetId })
    tabSocket.close()

    await cdp.send("Browser.close")
    await Promise.race([
      new Promise((resolve) => browser.once("exit", resolve)),
      delay(2_000),
    ])
    await stopBrowser(browser)
    socket.close()
    socket = undefined
    await delay(200)
    await rm(join(profile, "DevToolsActivePort"), { force: true })
    browser = launchBrowser(profile)
    debugPort = await browserDebugPort(profile, browser)
    socket = await pageSocket(debugPort)
    cdp = cdpSession(socket)
    trackPage(socket, origin, { errors, external, responses })
    await enablePage(cdp)
    started = requests.length
    await cdp.send("Page.navigate", { url: pageUrl })
    await cdp.waitFor(`document.querySelectorAll('[data-testid="pg-activity-table"] .entity-row').length === 1`, "browser-restart restoration")
    assertBootstrapBeforeApi(requests.slice(started), true)

    const postsBeforeLogout = requests.filter(({ method, path }) => method === "POST" && path === "/auth/session").length
    started = requests.length
    await cdp.evaluate(`document.querySelector('.top-actions button[title="Sign out"]').click()`)
    await cdp.waitFor(`document.querySelector('[data-testid="login-card"]') !== null`, "logout")
    assert.equal(requests.slice(started).filter(({ method, path }) => method === "DELETE" && path === "/auth/session").length, 1)
    started = requests.length
    await cdp.send("Page.reload")
    await cdp.waitFor(`document.querySelector('[data-testid="login-card"]') !== null`, "signed-out reload")
    await waitForRequests(() => requests.slice(started).some(({ method, path }) => method === "GET" && path === "/auth/session"))
    const signedOutReload = requests.slice(started)
    assert.equal(signedOutReload.some(({ path }) => path.startsWith("/api/")), false)
    assert.equal(requests.filter(({ method, path }) => method === "POST" && path === "/auth/session").length, postsBeforeLogout)

    await submitLogin(cdp)
    await cdp.waitFor(`document.querySelectorAll('[data-testid="pg-activity-table"] .entity-row').length === 1`, "relogin")
    const postsBeforeExpiry = requests.filter(({ method, path }) => method === "POST" && path === "/auth/session").length
    const deletesBeforeExpiry = requests.filter(({ method, path }) => method === "DELETE" && path === "/auth/session").length
    const responsesBeforeExpiry = responses.length
    rejectNextApi = true
    started = requests.length
    await cdp.evaluate(`document.querySelector('[data-testid="hour-previous"]').click()`)
    await cdp.waitFor(`document.querySelector('[data-testid="login-message"]')?.textContent.includes("session ended") === true`, "one expired-session transition")
    await delay(300)
    const expiryRequests = requests.slice(started)
    const expiryApi = expiryRequests.filter(({ path }) => path.startsWith("/api/"))
    assert.equal(expiryApi.length, 2)
    assert.equal(expiryApi.filter(({ path, query }) => path === "/api/hour" && query.includes("section=postgresql_summary")).length, 1)
    assert.equal(expiryRequests.filter(({ method, path }) => method === "DELETE" && path === "/auth/session").length, 1)
    assert.equal(requests.filter(({ method, path }) => method === "DELETE" && path === "/auth/session").length, deletesBeforeExpiry + 1)
    assert.equal(requests.filter(({ method, path }) => method === "POST" && path === "/auth/session").length, postsBeforeExpiry)
    const forcedResponses = responses.slice(responsesBeforeExpiry).filter(({ status }) => status === 401)
    assert.equal(forcedResponses.length, 1)
    assert.equal(forcedResponses[0]?.path.startsWith("/api/"), true)
    assert.equal(forcedResponses[0]?.challenge, null)

    const authorizedRequests = requests.filter(({ path }) => path.startsWith("/api/"))
    assert.ok(authorizedRequests.every(({ authorization, cookie, marker }) => (
      authorization === null && cookie === SESSION_COOKIE && marker === "1"
    )))
    const basicRequests = requests.filter(({ authorization }) => authorization !== null)
    assert.ok(basicRequests.every(({ method, path }) => method === "POST" && path === "/auth/session"))
    assert.deepEqual(errors, [])
    assert.deepEqual(external, [])
  } finally {
    socket?.close()
    await stopBrowser(browser)
    await new Promise((resolve) => server.close(resolve))
    await removeBrowserProfile(profile)
  }
})

test("recorded environment owns every rail and Inspector across cold routes and Back", { timeout: 120_000 }, async () => {
  const html = gunzipSync(await readFile(ARTIFACT))
  let container = true
  let heldLanes = null
  let holdLanes = true
  const hostKeys = ["cpu_busy", "cpu_stall", "memory", "io_stall"]
  const containerKeys = ["cg_cpu_share", "cg_cpu_psi", "cg_memory", "cg_io_psi"]
  const lanes = () => [
    ...timelineRecords(HOUR, container),
    ...[["cpu_busy", 88], ["cpu_stall", 12], ["memory", 77], ["io_stall", 9], ["pg_running", 3], ["pg_waiting", 1]].map(([lane, value]) => ({ record: "lane", segment_id: SEGMENT, lane, ts: String(AT), value })),
  ]
  const page = { errors: [], external: [], responses: [] }
  const server = createServer((request, response) => {
    const url = new URL(request.url ?? "/", "http://127.0.0.1")
    if (url.pathname === "/") { response.writeHead(200, { "Content-Type": "text/html; charset=utf-8" }); response.end(html); return }
    if (url.pathname === "/auth/session") return answerSession(request, response, { valid: true })
    if (url.pathname === "/api/instance-label") return answerInstanceLabel(response)
    if (url.pathname === "/api/catalog") return ndjson(response, [])
    if (url.pathname === "/api/events") return ndjson(response, slowQueryEventRecords())
    if (url.pathname === "/api/snapshot/neighbor") return answerSnapshotNeighbor(url, response)
    if (url.pathname === "/api/heatmap") return answerHeatmap(url, response)
    if (url.pathname === "/api/hour") {
      if (url.searchParams.has("section")) return ndjson(response, [])
      if (url.searchParams.get("part") === "lanes" && holdLanes) { heldLanes = response; return }
      return ndjson(response, lanes())
    }
    if (url.pathname === `/api/segments/${SEGMENT}/snapshot`) {
      const sections = new Set(url.searchParams.getAll("section"))
      const all = [...snapshotRecords(), ...systemSnapshotRecords(container)]
      const types = new Set(all.filter((record) => record.record === "layout" && sections.has(record.layout.logical_name)).map((record) => record.layout.type_id))
      return ndjson(response, all.filter((record) => record.record === "layout" ? types.has(record.layout.type_id) : record.record === "row" && types.has(record.type_id)))
    }
    response.writeHead(404); response.end()
  })
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve))
  const origin = `http://127.0.0.1:${server.address().port}`
  const profile = await mkdtemp(join(tmpdir(), "b-"))
  const browser = launchBrowser(profile)
  let socket
  try {
    socket = await pageSocket(await browserDebugPort(profile, browser))
    const cdp = cdpSession(socket)
    trackPage(socket, origin, page)
    await enablePage(cdp)
    await cdp.send("Emulation.setDeviceMetricsOverride", { deviceScaleFactor: 1, height: 900, mobile: false, width: 1280 })
    await cdp.send("Network.setCookie", { name: "kronika_session", url: origin, value: SESSION_COOKIE.slice(SESSION_COOKIE.indexOf("=") + 1) })
    const previewKeys = `[...document.querySelectorAll('[data-testid="timeline-preview-metric-select"] option')].map((option) => option.value)`
    const inspectorKeys = `[...document.querySelectorAll('[data-testid="timeline-metric-select"] option')].map((option) => option.value)`
    const verify = async (inspector = true) => {
      const expected = container ? containerKeys : hostKeys
      const excluded = container ? hostKeys : containerKeys
      await cdp.waitFor(`${JSON.stringify(expected)}.every((key) => (${previewKeys}).includes(key))`, "the recorded scope in the preview", 15_000)
      assert.deepEqual((await cdp.evaluate(previewKeys)).filter((key) => excluded.includes(key)), [])
      const cpu = container ? "25%" : "88%"
      const memory = container ? "40%" : "77%"
      const readings = await cdp.evaluate(`[...document.querySelectorAll('.timeline-lane-name')].map((name) => [name.textContent, name.closest('.lane-label').querySelector('[data-testid="lane-reading"]').textContent])`)
      assert.equal(readings.find(([name]) => name === "CPU")?.[1], cpu)
      assert.equal(readings.find(([name]) => name === "Memory")?.[1], memory)
      if (!inspector) return
      await cdp.evaluate(`document.querySelector('[data-testid="charts-toggle"]').click()`)
      await cdp.waitFor(`${JSON.stringify(expected)}.every((key) => (${inspectorKeys}).includes(key))`, "the recorded scope in the Inspector", 15_000)
      assert.deepEqual((await cdp.evaluate(inspectorKeys)).filter((key) => excluded.includes(key)), [])
      await cdp.evaluate(`document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))`)
    }
    for (const environment of [true, false]) {
      container = environment
      for (const route of ["events", "postgresql.activity"]) {
        holdLanes = true
        await cdp.send("Page.navigate", { url: `${origin}/?at=${AT}&view=${route}` })
        await waitForRequests(() => heldLanes !== null)
        assert.deepEqual((await cdp.evaluate(previewKeys)).filter((key) => [...hostKeys, ...containerKeys].includes(key)), [], "unknown scope draws no resource substitute")
        holdLanes = false
        ndjson(heldLanes, lanes()); heldLanes = null
        await verify()
      }
      for (const [index, label] of ["Host", "Processes", "Events", "PostgreSQL", "Processes"].entries()) {
        await cdp.evaluate(`([...document.querySelectorAll('.source-tabs button')].find((button) => button.textContent === ${JSON.stringify(label)})).click()`)
        await verify(index < 4)
        if (label === "Host") {
          await cdp.send("Emulation.setTouchEmulationEnabled", { enabled: true, maxTouchPoints: 1 })
          const targets = await cdp.evaluate(`[...document.querySelectorAll('button.use-verdict')].map((button) => { const rect = button.getBoundingClientRect(); return [rect.width, rect.height] })`)
          assert.ok(targets.length > 0)
          assert.ok(targets.every(([width, height]) => width >= 44 && height >= 44), JSON.stringify(targets))
        }
      }
      await cdp.evaluate(`history.back()`)
      await cdp.waitFor(`document.querySelector('.source-tabs button[aria-current="page"]')?.textContent === "PostgreSQL"`, "Back restores PostgreSQL")
      await verify()
    }
    assert.deepEqual(page.errors, [])
    assert.deepEqual(page.external, [])
  } finally {
    if (heldLanes !== null) { heldLanes.end(); heldLanes = null }
    socket?.close()
    await stopBrowser(browser)
    await new Promise((resolve) => server.close(resolve))
    await removeBrowserProfile(profile)
  }
})

test("clustered Locks graphs remain exactly selectable and dense metric names use the existing picker", { timeout: 90_000 }, async () => {
  const html = gunzipSync(await readFile(ARTIFACT))
  const times = [HOUR + 45_000_000, HOUR + 50_000_000, HOUR + 1_800_000_000]
  const records = timelineRecords(HOUR, true)
    .map(record => record.record === "finished_segment" ? { ...record, sections: [...record.sections, {
      logical_name: "pg_locks", physical_name: "pg_locks", type_id: "1011002", implementation: "postgresql", source_family: "postgresql", rows: "3", bytes: "256",
    }] } : record)
  records.push({ record: "finding", logical_name: "pg_stat_statements", kind: "known_bad", type_id: "1002003", field_ordinal: 11, row_ordinal: "90", ts: String(HOUR + 35_000_000) })
  records.push(...["pg_running", "pg_waiting", "pg_oldest_xact"].map(lane => ({ record: "lane", segment_id: SEGMENT, lane, ts: String(HOUR), value: 128 })))
  // Enough lane names that they no longer fit an 800 px rail.
  records.push(...["cpu_busy", "cpu_stall", "memory", "io_stall"].map(lane => ({ record: "lane", segment_id: SEGMENT, lane, ts: String(HOUR), value: 12 })))
  records.push(...times.flatMap((at, index) => [
    { record: "lane", segment_id: SEGMENT, lane: "pg_lock_waiting", ts: String(at), value: index + 1 },
    { record: "lane", segment_id: SEGMENT, lane: "pg_lock_graph", ts: String(at), value: null, locks: { waiting: index + 1, blockers: 1, prepared: false } },
  ]))
  const server = createServer((request, response) => {
    const url = new URL(request.url, "http://127.0.0.1")
    if (url.pathname === "/") { response.writeHead(200, { "Content-Type": "text/html" }); response.end(html); return }
    if (url.pathname === "/auth/session") { response.writeHead(204); response.end(); return }
    if (url.pathname === "/api/instance-label") return answerInstanceLabel(response)
    if (url.pathname === "/api/snapshot/neighbor") return answerSnapshotNeighbor(url, response)
    if (url.pathname === "/api/heatmap") return answerHeatmap(url, response)
    if (url.pathname === "/api/hour") return ndjson(response, url.searchParams.has("section") ? [] : records)
    if (url.pathname.endsWith("/snapshot")) {
      const at = Number(url.searchParams.get("at"))
      return ndjson(response, [
        layout("1000001", "instance_metadata", ["environment"]), row("1000001", "0", [1], at),
        layout("1011002", "pg_locks", ["ts", "pid", "blocked_by", "lock_tree_depth", "lock_tree_parent_pid"]),
        row("1011002", "0", [String(at), 4241, [], 1, null], at), row("1011002", "1", [String(at), 4242, [4241], 2, 4241], at),
      ])
    }
    return ndjson(response, [])
  })
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve))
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
    const selector = '[data-testid="lock-graph-cluster"]'
    const cluster = `document.querySelector('${selector}')`
    const at = 'new URL(location.href).searchParams.get("at")'
    const key = async (key, windowsVirtualKeyCode) => {
      await cdp.send("Input.dispatchKeyEvent", { type: "keyDown", key, code: key, windowsVirtualKeyCode })
      await cdp.send("Input.dispatchKeyEvent", { type: "keyUp", key, code: key, windowsVirtualKeyCode })
    }
    for (const width of [640, 1280]) for (const locale of ["en", "ru"]) {
      await cdp.send("Emulation.setDeviceMetricsOverride", { deviceScaleFactor: 1, height: 800, mobile: false, width })
      await cdp.send("Page.navigate", { url: `${origin}/?at=${AT}&view=pg.locks&lane=pg_lock_waiting` })
      await cdp.waitFor(`${cluster}?.options.length === 3`, "two exact clustered graphs")
      await settleLayout(cdp)
      await cdp.evaluate(`document.querySelector('[data-testid="locale-${locale}"]').click()`)
      assert.equal(await cdp.evaluate(`document.querySelector('[data-marker-count]') === null`), true, "Locks lane owns its marker track")
      const options = await cdp.evaluate(`[...${cluster}.options].map(option => ({ value: option.value, label: option.textContent, disabled: option.disabled }))`)
      assert.deepEqual(options.map(option => option.value), ["", ...times.slice(0, 2).map(String)])
      assert.equal(options[0].disabled, true)
      assert.match(options[1].label, locale === "en" ? /00:45.*1 waiting PIDs.*1 blocking PIDs/ : /00:45.*ожидают 1 PID.*блокируют 1 PID/)
      assert.match(options[2].label, locale === "en" ? /00:50.*2 waiting PIDs.*1 blocking PIDs/ : /00:50.*ожидают 2 PID.*блокируют 1 PID/)
      for (const index of [0, 1, 0, 0]) {
        const before = await cdp.evaluate(at)
        const bounds = await cdp.evaluate(`(() => { const element = ${cluster}; element.scrollIntoView({ block: "nearest" }); const box = element.getBoundingClientRect(), track = element.closest('[data-testid="chart-marker-track"]').getBoundingClientRect(); return { hit: document.elementFromPoint(box.x + box.width / 2, box.y + box.height / 2) === element, left: box.left, right: box.right, trackLeft: track.left, trackRight: track.right } })()`)
        assert.equal(bounds.hit, true, JSON.stringify(bounds))
        assert.ok(bounds.left >= bounds.trackLeft && bounds.right <= bounds.trackRight, JSON.stringify(bounds))
        await clickCenter(cdp, selector)
        assert.equal(await cdp.evaluate(at), before, "opening native select must not move the chart cursor")
        await key("Escape", 27)
        await cdp.evaluate(`(() => { const element = ${cluster}; element.value = ${JSON.stringify(String(times[index]))}; element.dispatchEvent(new Event('change', { bubbles: true })) })()`)
        await cdp.waitFor(`${at} === "${times[index]}" && ${cluster}.value === "" && document.querySelector('.lock-tree-pid')?.textContent === "4241"`, "exact graph cursor and Locks tree").catch(async error => { throw new Error(`${error.message}: ${JSON.stringify(await cdp.evaluate(`({ url: location.href, value: ${cluster}?.value, body: document.body.innerText, errors: ${JSON.stringify(page.errors)} })`))}`) })
      }
      if (width === 640) {
        const geometry = await cdp.evaluate(`(() => { const picker = document.querySelector('[data-testid="timeline-preview-metric-select"]'), box = picker.getBoundingClientRect(), style = getComputedStyle(picker), canvas = document.createElement('canvas').getContext('2d'); canvas.font = style.font; return { compact: document.querySelector('.timeline-lane-slot')?.dataset.compact === "true", clipped: [...document.querySelectorAll('.timeline-lane-name, .timeline-lane-reading')].filter((node) => node.scrollWidth > node.clientWidth + 1).map((node) => node.textContent), labelWidth: canvas.measureText(picker.selectedOptions[0].textContent).width, width: box.width, stripVisible: getComputedStyle(document.querySelector('.timeline-lanes')).visibility, height: document.querySelector('.workspace > .timeline-preview').getBoundingClientRect().height }; })()`)
        if (geometry.compact) {
          assert.ok(geometry.width > geometry.labelWidth + 20, JSON.stringify(geometry))
          assert.equal(geometry.stripVisible, "hidden")
          assert.equal(geometry.height, 124)
        } else {
          assert.equal(geometry.stripVisible, "visible", JSON.stringify(geometry))
          assert.deepEqual(geometry.clipped, [], JSON.stringify(geometry))
        }
      } else {
        // Lane names still fit here: readings may hide, the strip itself stays.
        await cdp.waitFor(`document.querySelector('.timeline-lane-slot')?.dataset.compact !== "true" && getComputedStyle(document.querySelector('.timeline-lanes')).visibility === "visible"`, "laptop rail keeps the lane strip")
      }
    }
    await cdp.send("Emulation.setDeviceMetricsOverride", { deviceScaleFactor: 1, height: 800, mobile: false, width: 3000 })
    await cdp.waitFor(`document.querySelector('.timeline-lane-slot')?.dataset.compact !== "true"`, "wide rail restores visible tabs")
    await cdp.evaluate(`(() => { const picker = document.querySelector('[data-testid="timeline-preview-metric-select"]'); picker.value = "pg_waiting"; picker.dispatchEvent(new Event("change", { bubbles: true })) })()`)
    await cdp.waitFor(`document.querySelector('[data-marker-count]') !== null && ${cluster} === null`, "other lanes retain generic findings")
    await clickCenter(cdp, '[data-marker-count]')
    await cdp.waitFor(`${at} === "${HOUR + 35_000_000}" && new URL(location.href).searchParams.get("view") === "pg.statements"`, "generic finding keeps its recorded Statements action")
    assert.deepEqual(page.errors, [])
    assert.deepEqual(page.external, [])
  } finally {
    socket?.close()
    await stopBrowser(browser)
    server.closeAllConnections()
    await new Promise(resolve => server.close(resolve))
    await removeBrowserProfile(profile)
  }
})
