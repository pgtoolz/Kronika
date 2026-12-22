import assert from "node:assert/strict"
import { mkdtemp, readFile } from "node:fs/promises"
import { createServer } from "node:http"
import { tmpdir } from "node:os"
import { join } from "node:path"
import test from "node:test"
import { gunzipSync } from "node:zlib"
import {
  AFTER_AT,
  answerSession,
  ARTIFACT,
  AT,
  AUGUST_HOUR,
  BEFORE_AT,
  browserDebugPort,
  browserIsAuthenticated,
  cdpSession,
  delay,
  DST_EDT_HOUR,
  DST_EST_HOUR,
  expectedUnauthorizedLog,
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
  unauthorized,
  waitForRequests,
  ZONE_LABEL,
  ZONE_VALUE,
} from "./artifact-browser.mjs"
import {
  assertCompactTimelineContained,
  assertDetailRowsDoNotOverlap,
  assertHoverGeometryStable,
  assertSearchControlContained,
  settleLayout,
} from "./artifact-geometry.mjs"
import {
  answerHeatmap,
  answerSnapshotNeighbor,
  emptyPlanQueryRecords,
  exactIndexRecords,
  INLINE_QUERY_PRIMARY,
  inlinePlanQueryRecords,
  planRecords,
  planStatementRecords,
  relationRecords,
  snapshotRecords,
  statementRecords,
  systemSnapshotRecords,
  timelineRecords,
  VADV_TEXT_PLAN,
} from "./artifact-records.mjs"
import { networkLaneRecords } from "./artifact-system-records.mjs"

test("the production artifact preserves wire keys and exact finding page state", { timeout: 120_000 }, async () => {
  const html = gunzipSync(await readFile(ARTIFACT))
  const requests = []
  const authState = { valid: false }
  let heldContextPage = null
  let heldSystemPage = null
  let systemPageWasHeld = false
  let relationMode = "single"
  let inlinePlanQueryMode = "ready"
  let contextPageRequested
  let systemPageRequested
  const contextPage = new Promise((resolve) => { contextPageRequested = resolve })
  const systemPage = new Promise((resolve) => { systemPageRequested = resolve })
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
      response.end(JSON.stringify({ record: "instance_label", database: "artifact_db" }))
      return
    }
    if (url.pathname === "/api/snapshot/neighbor") return answerSnapshotNeighbor(url, response)
    if (url.pathname === "/api/heatmap") return answerHeatmap(url, response)
    if (url.pathname === "/api/catalog") {
      ndjson(response, [])
      return
    }
    if (url.pathname === "/api/hour") {
      const from = Number(url.searchParams.get("from") ?? HOUR)
      ndjson(response, [...timelineRecords(from), ...networkLaneRecords(from)])
      return
    }
    if (url.pathname === `/api/segments/${SEGMENT}/snapshot`) {
      const sections = url.searchParams.getAll("section")
      if (sections.includes("pg_store_plans")) {
        ndjson(response, planRecords())
      } else if (url.searchParams.has("row_ordinal") && sections.includes("pg_stat_user_indexes")) {
        ndjson(response, exactIndexRecords())
      } else if (url.searchParams.has("row_ordinal")) {
        ndjson(response, statementRecords(false))
      } else if (sections.includes("pg_stat_statements")) {
        const inline = url.searchParams.get("search") === "query_id:42"
          && url.searchParams.get("page_size") === "1"
          && url.searchParams.get("first_match") === "1"
          && !url.searchParams.has("text")
        if (inline) {
          if (inlinePlanQueryMode === "error") {
            response.writeHead(503)
            response.end()
          } else {
            ndjson(response, inlinePlanQueryMode === "empty" ? emptyPlanQueryRecords() : inlinePlanQueryRecords())
          }
          return
        }
        const planNavigation = url.searchParams.get("search") === "database:operators AND role:reporter AND query_id:42"
        if (planNavigation) {
          ndjson(response, planStatementRecords())
          return
        }
        const filtered = ["queryid", "userid", "dbid", "toplevel"].every((field) => url.searchParams.has(`where.${field}`))
        if (filtered && heldContextPage === null) {
          heldContextPage = response
          contextPageRequested()
        } else {
          // The workload scope lists only application statements and counts the collector's own in the trailer.
          const workload = url.searchParams.get("scope") === "workload"
          const records = filtered ? statementRecords(true) : statementRecords(true, 4_807, true, 50)
          ndjson(response, filtered ? records : records.map((record) => record.record === "snapshot_page"
            ? { ...record, excluded: workload ? "1" : "0" }
            : workload || record.record !== "row" || record.ordinal !== "91" ? record : {
              ...record,
              values: record.values.map((stored, index) => index === 7 ? "/* kronika:1.0.0 statements */ select monitor" : stored),
            }))
        }
      } else if (sections.includes("pg_stat_user_tables") || sections.includes("pg_stat_user_indexes")) {
        ndjson(response, relationRecords(url, relationMode))
      } else if (sections.includes("os_cpu")) {
        if (systemPageWasHeld) {
          ndjson(response, systemSnapshotRecords())
        } else {
          systemPageWasHeld = true
          heldSystemPage = response
          systemPageRequested()
        }
      } else if (sections.includes("pg_stat_activity")) {
        ndjson(response, snapshotRecords())
      } else {
        ndjson(response, [])
      }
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
    const errors = []
    const external = []
    socket.addEventListener("message", (event) => {
      const message = JSON.parse(event.data)
      if (message.method === "Runtime.exceptionThrown") {
        errors.push(message.params.exceptionDetails.exception?.description ?? message.params.exceptionDetails.text)
      }
      if (message.method === "Runtime.consoleAPICalled" && ["assert", "error"].includes(message.params.type)) {
        errors.push(message.params.args.map((argument) => argument.value ?? argument.description ?? "").join(" "))
      }
      if (message.method === "Log.entryAdded" && message.params.entry.level === "error") {
        if (!expectedUnauthorizedLog(message.params.entry.text)) errors.push(message.params.entry.text)
      }
      if (message.method === "Network.loadingFailed"
        && message.params.canceled !== true
        && message.params.errorText !== "net::ERR_ABORTED") {
        errors.push(message.params.errorText)
      }
      if (message.method === "Network.responseReceived" && message.params.response.status >= 400) {
        const response = message.params.response
        const url = new URL(response.url)
        if (!(response.status === 401 && url.origin === origin && url.pathname === "/auth/session")) {
          errors.push(`${response.status}:${response.url}`)
        }
      }
      if (message.method === "Network.requestWillBeSent") {
        const requested = message.params.request.url
        if (/^https?:/.test(requested) && new URL(requested).origin !== origin) external.push(requested)
      }
    })
    await Promise.all([
      cdp.send("Page.enable"),
      cdp.send("Runtime.enable"),
      cdp.send("Network.enable"),
      cdp.send("Log.enable"),
    ])
    await cdp.send("Emulation.setDeviceMetricsOverride", { deviceScaleFactor: 1, height: 768, mobile: false, width: 1366 })
    await cdp.send("Emulation.setTimezoneOverride", { timezoneId: "America/New_York" })
    await cdp.send("Page.navigate", { url: `${origin}/?at=${AT}&view=pg.activity` })
    await cdp.waitFor(`document.querySelector('[data-testid="login-card"]') !== null`, "login form")
    await cdp.evaluate(`(() => {
      const set = (name, value) => {
        const input = document.querySelector('[name="' + name + '"]')
        Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value").set.call(input, value)
        input.dispatchEvent(new Event("input", { bubbles: true }))
      }
      set("username", "artifact")
      set("password", "wire")
      document.querySelector("form").requestSubmit()
    })()`)
    await cdp.waitFor(
      `document.querySelectorAll('[data-testid="pg-activity-table"] .entity-row').length === 1`,
      "the snapshot-backed Activity row",
      15_000,
    )
    const rendered = await cdp.evaluate(`(() => ({
      row: document.querySelector('[data-testid="pg-activity-table"] .entity-row').textContent,
      missing: document.querySelector('[data-testid="cursor-behind"]')?.textContent ?? null,
    }))()`)
    assert.match(rendered.row, /4242/)
    assert.match(rendered.row, /select artifact_wire_contract/)
    assert.equal(rendered.missing, null)
    await assertCompactTimelineContained(cdp, ".workspace .section-bar", "PostgreSQL")
    await cdp.send("Emulation.setDeviceMetricsOverride", { deviceScaleFactor: 1, height: 768, mobile: false, width: 1366 })
    assert.ok(requests.some(({ path }) => path === `/api/segments/${SEGMENT}/snapshot`))
    const firstApi = requests.findIndex(({ path }) => path.startsWith("/api/"))
    const login = requests.findIndex(({ method, path }) => method === "POST" && path === "/auth/session")
    assert.ok(login > requests.findIndex(({ method, path }) => method === "GET" && path === "/auth/session"))
    assert.ok(firstApi > login, JSON.stringify(requests.slice(0, firstApi + 1), null, 2))
    assert.deepEqual(
      requests.filter(({ authorization }) => authorization !== null).map(({ authorization, method, path }) => ({ authorization, method, path })),
      [{ authorization: "Basic YXJ0aWZhY3Q6d2lyZQ==", method: "POST", path: "/auth/session" }],
    )
    assert.ok(requests.filter(({ path }) => path.startsWith("/api/")).every(({ authorization, cookie, marker }) => (
      authorization === null && cookie === SESSION_COOKIE && marker === "1"
    )))
    const localClocks = await cdp.evaluate(`(() => ({
      cursor: document.querySelector('[data-testid="cursor-time"]')?.textContent,
      cursorSecondary: document.querySelector('[data-testid="cursor-time"] small')?.textContent ?? null,
      hour: document.querySelector('[data-testid="hour-picker-trigger"] strong')?.textContent,
      hourContext: document.querySelector('[data-testid="hour-picker-trigger"] .hour-trigger-date')?.textContent,
      sample: document.querySelector('.cursor-time')?.textContent.includes('Sample'),
    }))()`)
    assert.match(localClocks.cursor, /01:30:00/)
    assert.doesNotMatch(localClocks.cursor, /GMT|UTC|\.\d{3}(?!\d)/)
    assert.equal(localClocks.cursorSecondary, null)
    assert.equal(localClocks.hour, "01:00–02:00")
    assert.match(localClocks.hourContext, /08\/13\/2026/)
    assert.doesNotMatch(localClocks.hourContext, /GMT|UTC/)
    assert.equal(localClocks.sample, false)

    const initialTheme = await cdp.evaluate(`document.documentElement.dataset.theme`)
    const alternateTheme = initialTheme === "dark" ? "light" : "dark"
    await cdp.evaluate(`document.querySelector('[aria-label="Theme"]').click()`)
    await cdp.waitFor(`document.documentElement.dataset.theme === ${JSON.stringify(alternateTheme)}`, "the alternate theme")

    await cdp.evaluate(`document.querySelector('[data-testid="hour-picker-trigger"]').click()`)
    await cdp.waitFor(`document.querySelector('[data-testid="picker-month"]')?.textContent.includes("August") === true`, "the August calendar")
    const initialPicker = await cdp.evaluate(`(() => ({
      currentAction: document.querySelector('[data-testid="hour-current"]')?.tagName,
      currentDay: document.querySelector('[data-testid="day-cell"][data-day="2026-08-13"]')?.getAttribute('aria-pressed'),
      currentHour: document.querySelector('[data-testid="hour-cell"][data-instant="${HOUR}"]')?.getAttribute('aria-pressed'),
      boundaryDayDisabled: document.querySelector('[data-testid="day-cell"][data-day="2026-08-09"]')?.disabled,
      boundaryDayVisible: document.querySelector('[data-testid="day-cell"][data-day="2026-08-09"]')?.getBoundingClientRect().height > 0,
      headerToggle: document.querySelector('[data-testid="hour-popover"] > header button') !== null,
      hourCount: document.querySelectorAll('[data-testid="hour-cell"]').length,
      popovers: document.querySelectorAll('[data-testid="hour-popover"]').length,
      separateControls: document.querySelector('[data-testid="hour-popover"]').querySelectorAll('input, select').length,
      unavailableDay: document.querySelector('[data-testid="day-cell"][data-day="2026-08-12"]')?.disabled,
    }))()`)
    assert.deepEqual(initialPicker, {
      currentAction: "STRONG",
      currentDay: "true",
      currentHour: "true",
      boundaryDayDisabled: false,
      boundaryDayVisible: true,
      headerToggle: false,
      hourCount: 2,
      popovers: 1,
      separateControls: 0,
      unavailableDay: true,
    })
    for (const [width, height] of [[1920, 1080], [1366, 768], [1024, 768]]) {
      await cdp.send("Emulation.setDeviceMetricsOverride", { deviceScaleFactor: 1, height, mobile: false, width })
      await cdp.evaluate("document.fonts.ready.then(() => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))))")
      const size = await cdp.evaluate(`(() => {
        const popover = document.querySelector('[data-testid="hour-popover"]').getBoundingClientRect()
        const calendar = document.querySelector('[data-testid="day-picker"]').getBoundingClientRect()
        const hours = document.querySelector('[data-testid="hour-grid"]').getBoundingClientRect()
        const boundaryDay = document.querySelector('[data-testid="day-cell"][data-day="2026-08-09"]').getBoundingClientRect()
        return {
          calendar: { bottom: calendar.bottom, left: calendar.left, right: calendar.right, top: calendar.top },
          clientHeight: document.documentElement.clientHeight,
          clientWidth: document.documentElement.clientWidth,
          boundaryDay: { bottom: boundaryDay.bottom, left: boundaryDay.left, right: boundaryDay.right, top: boundaryDay.top },
          hours: { bottom: hours.bottom, left: hours.left, right: hours.right, top: hours.top },
          popover: { bottom: popover.bottom, left: popover.left, right: popover.right, top: popover.top },
          scrollWidth: document.documentElement.scrollWidth,
        }
      })()`)
      assert.ok(size.scrollWidth <= size.clientWidth, `${width}px picker overflow: ${JSON.stringify(size)}`)
      assert.ok(size.popover.left >= 0 && size.popover.right <= size.clientWidth, `${width}px horizontal picker bounds: ${JSON.stringify(size)}`)
      assert.ok(size.popover.top >= 0 && size.popover.bottom <= size.clientHeight, `${width}px vertical picker bounds: ${JSON.stringify(size)}`)
      assert.ok(size.boundaryDay.left >= size.calendar.left && size.boundaryDay.right <= size.calendar.right, `${width}px boundary-day visibility: ${JSON.stringify(size)}`)
      assert.ok(size.calendar.right <= size.hours.left, `${width}px picker columns: ${JSON.stringify(size)}`)
    }
    await cdp.send("Emulation.setDeviceMetricsOverride", { deviceScaleFactor: 1, height: 900, mobile: false, width: 480 })
    await settleLayout(cdp)
    const narrow = await cdp.evaluate(`(() => {
      const calendar = document.querySelector('[data-testid="day-picker"]').getBoundingClientRect()
      const hours = document.querySelector('[data-testid="hour-grid"]').getBoundingClientRect()
      const popover = document.querySelector('[data-testid="hour-popover"]').getBoundingClientRect()
      return { calendarBottom: calendar.bottom, clientWidth: document.documentElement.clientWidth, hoursTop: hours.top, popoverLeft: popover.left, popoverRight: popover.right, scrollWidth: document.documentElement.scrollWidth }
    })()`)
    assert.ok(narrow.calendarBottom <= narrow.hoursTop, `narrow picker stack: ${JSON.stringify(narrow)}`)
    assert.ok(narrow.popoverLeft >= 0 && narrow.popoverRight <= narrow.clientWidth && narrow.scrollWidth <= narrow.clientWidth, `narrow picker bounds: ${JSON.stringify(narrow)}`)
    await cdp.send("Emulation.setDeviceMetricsOverride", { deviceScaleFactor: 1, height: 768, mobile: false, width: 1366 })
    await cdp.evaluate(`document.querySelector('[data-testid="hour-cell"][data-instant="${HOUR}"]').dispatchEvent(new KeyboardEvent('keydown', { bubbles: true, cancelable: true, key: 'ArrowRight' }))`)
    assert.equal(await cdp.evaluate(`document.activeElement?.dataset.instant`), String(HOUR + HOUR_US))
    await cdp.evaluate(`window.dispatchEvent(new KeyboardEvent('keydown', { bubbles: true, cancelable: true, key: 'Escape' }))`)
    await cdp.waitFor(`document.querySelector('[data-testid="hour-popover"]') === null`, "picker Escape close")
    assert.equal(await cdp.evaluate(`document.activeElement === document.querySelector('[data-testid="hour-picker-trigger"]')`), true)
    await cdp.evaluate(`document.querySelector('[aria-label="Theme"]').click()`)
    await cdp.waitFor(`document.documentElement.dataset.theme === ${JSON.stringify(initialTheme)}`, "the initial theme")

    await cdp.evaluate(`document.querySelector('[data-testid="hour-picker-trigger"]').click()`)
    await cdp.waitFor(`document.querySelector('[data-testid="day-cell"][data-day="2026-08-09"]')?.getBoundingClientRect().height > 0`, "boundary day immediately visible")
    await cdp.evaluate(`document.querySelector('[data-testid="day-cell"][data-day="2026-08-09"]').click()`)
    await cdp.waitFor(`document.querySelector('[data-testid="day-cell"][data-day="2026-08-09"]')?.getAttribute('aria-pressed') === "true"`, "the local August 9 hours")
    assert.equal(await cdp.evaluate(`document.querySelectorAll('[data-testid="hour-cell"]').length`), 1)
    await cdp.evaluate(`document.querySelector('[data-testid="hour-cell"][data-instant="${AUGUST_HOUR}"]').click()`)
    await cdp.waitFor(`document.querySelector('[data-testid="hour-picker-trigger"] strong')?.textContent === "23:00–00:00"`, "the exact local boundary hour")
    await cdp.waitFor(`Math.floor(Number(new URLSearchParams(location.search).get("at")) / ${HOUR_US}) * ${HOUR_US} === ${AUGUST_HOUR}`, "the exact boundary address")
    assert.equal(await cdp.evaluate(`document.activeElement === document.querySelector('[data-testid="hour-picker-trigger"]')`), true)
    const augustRequest = requests.find(({ path, query }) => path === "/api/hour" && new URLSearchParams(query).get("from") === String(AUGUST_HOUR))
    assert.notEqual(augustRequest, undefined)
    assert.equal(new URLSearchParams(augustRequest.query).get("to"), String(AUGUST_HOUR + HOUR_US - 1))

    await cdp.evaluate(`document.querySelector('[data-testid="hour-picker-trigger"]').click()`)
    await cdp.evaluate(`document.querySelector('[data-testid="day-cell"][data-day="2026-08-13"]').click()`)
    await cdp.waitFor(`document.querySelector('[data-testid="hour-cell"][data-instant="${HOUR + HOUR_US}"]') !== null`, "the recorded August 13 hour")
    await cdp.evaluate(`document.querySelector('[data-testid="hour-cell"][data-instant="${HOUR + HOUR_US}"]').click()`)
    await cdp.waitFor(`document.querySelector('[data-testid="hour-picker-trigger"] strong')?.textContent === "02:00–03:00"`, "the recorded local August 13 selection")
    await cdp.evaluate(`document.querySelector('[data-testid="hour-previous"]').click()`)
    await cdp.waitFor(`document.querySelector('[data-testid="hour-picker-trigger"] strong')?.textContent === "23:00–00:00"`, "the previous catalogued instant")
    await cdp.waitFor(`Math.floor(Number(new URLSearchParams(location.search).get("at")) / ${HOUR_US}) * ${HOUR_US} === ${AUGUST_HOUR}`, "the previous catalogued address")
    const originalAddress = await cdp.evaluate(`(() => { const url = new URL(location.href); url.searchParams.set("at", "${AT}"); return url.href })()`)
    await cdp.send("Page.navigate", { url: originalAddress })
    await cdp.waitFor(`document.querySelector('[data-testid="hour-picker-trigger"] strong')?.textContent === "01:00–02:00"`, "the original exact selection", 15_000)

    await cdp.evaluate(`document.querySelector('[data-testid="hour-picker-trigger"]').click()`)
    await cdp.waitFor(`document.querySelector('[aria-label="Next month"]') !== null`, "the reopened month controls")
    await cdp.evaluate(`document.querySelector('[aria-label="Next month"]').click()`)
    await cdp.waitFor(`document.querySelector('[data-testid="picker-month"]')?.textContent.includes("December 2026") === true`, "the next catalog month")
    await cdp.evaluate(`document.querySelector('[aria-label="Next month"]').click()`)
    await cdp.waitFor(`document.querySelector('[data-testid="picker-month"]')?.textContent.includes("January 2027") === true`, "the next year month")
    await cdp.evaluate(`document.querySelector('[aria-label="Previous month"]').click()`)
    await cdp.waitFor(`document.querySelector('[data-testid="picker-month"]')?.textContent.includes("December 2026") === true`, "the previous year month")
    await cdp.evaluate(`document.querySelector('[aria-label="Previous month"]').click()`)
    await cdp.waitFor(`document.querySelector('[data-testid="picker-month"]')?.textContent.includes("August 2026") === true`, "the selected month restored")
    await cdp.evaluate(`window.dispatchEvent(new KeyboardEvent('keydown', { bubbles: true, key: 'Escape' }))`)

    await cdp.evaluate(`document.querySelector('[data-testid="locale-ru"]').click(); document.querySelector('[data-testid="hour-picker-trigger"]').click()`)
    await cdp.waitFor(`document.querySelector('[data-testid="picker-month"]')?.textContent.toLocaleLowerCase("ru").includes("август") === true`, "the Russian calendar month")
    const russianPicker = await cdp.evaluate(`(() => ({
      context: document.querySelector('[data-testid="hour-popover"] > header > span')?.textContent ?? null,
      day: document.querySelector('[data-testid="day-cell"][data-day="2026-08-13"]')?.getAttribute('aria-label'),
      text: document.querySelector('[data-testid="hour-popover"]')?.textContent ?? "",
      zoneLabel: ${ZONE_LABEL} ?? "",
    }))()`)
    assert.equal(russianPicker.context, null)
    assert.match(russianPicker.day, /13\.08\.2026/)
    assert.doesNotMatch(russianPicker.text, /GMT|UTC/)
    assert.equal(russianPicker.zoneLabel, "Местное")
    assert.equal(await cdp.evaluate(`document.querySelector('.cursor-time')?.textContent.includes('Отсчёт')`), false)
    await cdp.evaluate(`document.body.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, pointerType: 'mouse' }))`)
    await cdp.waitFor(`document.querySelector('[data-testid="hour-popover"]') === null`, "picker outside close")
    await cdp.evaluate(`document.querySelector('[data-testid="locale-en"]').click()`)

    await cdp.evaluate(`document.querySelector('[data-testid="locale-ru"]').click()`)
    await switchZone(cdp, "utc")
    await cdp.waitFor(`document.documentElement.lang === "ru" && ${ZONE_VALUE} === "utc" && document.querySelector('[data-testid="cursor-time"]')?.textContent.includes("05:30:00")`, "the UTC re-render")
    const utcClocks = await cdp.evaluate(`(() => ({
      cursor: document.querySelector('[data-testid="cursor-time"]')?.textContent,
      cursorSecondary: document.querySelector('[data-testid="cursor-time"] small') !== null,
      hour: document.querySelector('[data-testid="hour-picker-trigger"]')?.textContent,
      hourZoneSuffix: document.querySelector('[data-testid="hour-picker-trigger"] .hour-trigger-date')?.textContent.includes('UTC') ?? false,
      zoneLabel: ${ZONE_LABEL} ?? "",
    }))()`)
    assert.equal(utcClocks.zoneLabel, "UTC")
    assert.match(utcClocks.cursor, /05:30:00/)
    assert.match(utcClocks.hour, /05:00–06:00/)
    assert.doesNotMatch(utcClocks.cursor, /GMT|UTC|\.\d{3}(?!\d)/)
    assert.doesNotMatch(utcClocks.hour, /GMT|UTC|\.\d{3}(?!\d)/)
    assert.equal(utcClocks.cursorSecondary, false)
    assert.equal(utcClocks.hourZoneSuffix, false)
    await cdp.evaluate(`document.querySelector('[data-testid="locale-en"]').click()`)
    await switchZone(cdp, "browser")
    await cdp.waitFor(`document.documentElement.lang === "en" && ${ZONE_VALUE} === "browser" && ${ZONE_LABEL} === "Local" && document.querySelector('[data-testid="cursor-time"]')?.textContent.includes("01:30:00")`, "the local-time restore")

    await cdp.evaluate(`([...document.querySelectorAll(".section-bar__tabs button")].find((button) => button.textContent === "Tables")).click()`)
    await cdp.waitFor(`document.querySelectorAll('[data-testid="pg-tables-table"] .entity-row').length === 1`, "the relation wire row")
    const postgresJoinGap = await cdp.evaluate(`(() => {
      const timeline = document.querySelector('.timeline-shell').getBoundingClientRect()
      const controls = document.querySelector('.workspace .section-bar').getBoundingClientRect()
      return controls.top - timeline.bottom
    })()`)
    assert.ok(Math.abs(postgresJoinGap - 8) <= 1, `PostgreSQL major-region gap ${postgresJoinGap}px`)
    const relationRow = await cdp.evaluate(`document.querySelector('[data-testid="pg-tables-table"] .entity-row').textContent`)
    assert.match(relationRow, /artifact_db/)
    assert.match(relationRow, /artifact_table/)
    const tablePresentation = await cdp.evaluate(`(() => ({
      cells: [...document.querySelectorAll('[data-testid="pg-tables-table"] .entity-row [role="cell"]')].map((cell) => cell.textContent),
      headers: [...document.querySelectorAll('[data-testid="pg-tables-table"] [role="columnheader"]')].map((header) => header.textContent),
    }))()`)
    assert.equal(tablePresentation.cells.includes("42"), false)
    assert.equal(tablePresentation.cells.includes("73"), false)
    assert.doesNotMatch(tablePresentation.headers.join(" "), /Database ID|Table OID|Index OID/)
    const relationRequest = requests.find(({ query }) => query.includes("section=pg_stat_user_tables") && query.includes("group=object"))
    assert.notEqual(relationRequest, undefined, JSON.stringify(requests.map(({ query }) => query), null, 2))
    const relationQuery = new URLSearchParams(relationRequest.query)
    assert.equal(relationQuery.get("group"), "object")
    assert.equal(relationQuery.get("page_size"), "200")
    assert.equal(relationQuery.getAll("field").includes("datid"), true)
    assert.equal(relationQuery.getAll("field").includes("relid"), true)
    await cdp.evaluate(`document.querySelector('[data-testid="pg-tables-table"] .entity-row').click()`)
    await cdp.waitFor(`document.querySelector('[data-testid="pg-relation-detail"]') !== null`, "the table detail")
    const tableDetail = await cdp.evaluate(`(() => {
      const detail = document.querySelector('[data-testid="pg-relation-detail"]')
      const rows = [...detail.querySelectorAll('dl > .detail-row')]
      return {
        compactRows: rows.length,
        maxRowHeight: Math.max(...rows.map((row) => row.getBoundingClientRect().height)),
        aligned: rows.every((row) => { const term = row.querySelector('dt').getBoundingClientRect(); const value = row.querySelector('dd').getBoundingClientRect(); return value.left > term.left && Math.abs(value.top - term.top) <= 2 }),
        labels: [...detail.querySelectorAll('dt')].map((label) => label.textContent),
        values: [...detail.querySelectorAll('dd')].map((value) => value.textContent),
      }
    })()`)
    assert.ok(tableDetail.compactRows > 0 && tableDetail.maxRowHeight <= 35 && tableDetail.aligned, JSON.stringify(tableDetail))
    assert.doesNotMatch(tableDetail.labels.join(" "), /Database ID|Table OID|Index OID/)
    assert.equal(tableDetail.values.includes("42"), false)
    assert.equal(tableDetail.values.includes("73"), false)
    await cdp.evaluate(`document.querySelector(".inspector-close").click()`)

    relationMode = "long"
    await cdp.evaluate(`([...document.querySelectorAll('[data-testid="pg-relation-lenses"] button')].find((button) => button.textContent === "Size and buffers")).click()`)
    await cdp.evaluate(`(() => { const button = document.querySelector('[data-testid="column-mode"]'); if (button?.getAttribute('aria-pressed') !== 'true') button?.click() })()`)
    await cdp.waitFor(`(() => { const node = document.querySelector('[data-testid="pg-tables-table"] .entity-scroll'); return node !== null && node.scrollWidth > node.clientWidth })()`, "the wide size and buffers table")
    await cdp.waitFor(`document.querySelector('[data-testid="pg-tables-table"] [data-testid="virtual-body"]')?.style.height === "5200px"`, "the long virtual relation table")
    const estimate = await cdp.evaluate(`(() => {
      const node = [...document.querySelectorAll('[data-testid="pg-tables-table"] [title]')].find((cell) => cell.title.includes('9,007,199,254,740,993'))
      return node === undefined ? null : { label: node.getAttribute('aria-label'), text: node.textContent, title: node.title }
    })()`)
    assert.deepEqual(estimate, { label: "≈9,007,199,254,740,993 rows", text: "≈9.01E15 rows", title: "≈9,007,199,254,740,993 rows" })
    for (const [width, height] of [[1920, 1080], [1366, 768], [1024, 768], [1024, 1366]]) {
      await cdp.send("Emulation.setDeviceMetricsOverride", { deviceScaleFactor: 1, height, mobile: false, width })
      await cdp.evaluate("document.fonts.ready.then(() => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))))")
      const initial = await cdp.evaluate(`(() => {
        const table = document.querySelector('[data-testid="pg-tables-table"]')
        const body = table.querySelector('.entity-scroll')
        const layout = document.querySelector('.pg-entity-layout')
        const paging = document.querySelector('[data-testid="table-paging"]')
        const sticky = table.querySelector('.entity-header-cell.entity-sticky')
        const bodyRect = body.getBoundingClientRect()
        const contentBottom = Math.max(layout.getBoundingClientRect().bottom, paging?.getBoundingClientRect().bottom ?? 0)
        const firstRow = table.querySelector('.entity-row')
        return {
          bodyClientWidth: body.clientWidth,
          bodyHeight: body.clientHeight,
          bodyScrollWidth: body.scrollWidth,
          clientWidth: document.documentElement.clientWidth,
          clientHeight: document.documentElement.clientHeight,
          contentBottom,
          documentScrollWidth: document.documentElement.scrollWidth,
          railBottom: bodyRect.bottom,
          railHeight: body.offsetHeight - body.clientHeight,
          railTabIndex: body.tabIndex,
          railVisible: bodyRect.bottom <= document.documentElement.clientHeight + .5,
          rowHeight: firstRow?.getBoundingClientRect().height ?? 0,
          stickyLeft: sticky.getBoundingClientRect().left,
          tableLeft: bodyRect.left,
          virtualHeight: table.querySelector('[data-testid="virtual-body"]').getBoundingClientRect().height,
          visibleRows: [...table.querySelectorAll('.entity-row')].filter((row) => {
            const rect = row.getBoundingClientRect()
            return rect.bottom > bodyRect.top && rect.top < bodyRect.bottom
          }).length,
        }
      })()`)
      assert.ok(initial.bodyScrollWidth > initial.bodyClientWidth, `${width}px wide table: ${JSON.stringify(initial)}`)
      // The virtualizer fills the scroll body: as many rows as fit, no gap.
      assert.ok(initial.visibleRows >= Math.floor(initial.bodyHeight / initial.rowHeight) - 1, `${width}x${height} visible rows: ${JSON.stringify(initial)}`)
      assert.equal(initial.virtualHeight, 5200, `${width}x${height} virtual height`)
      assert.ok(initial.contentBottom <= initial.clientHeight && initial.clientHeight - initial.contentBottom <= 24, `${width}x${height} remaining viewport: ${JSON.stringify(initial)}`)
      assert.equal(initial.railTabIndex, 0, `${width}px focusable horizontal rail`)
      assert.ok(initial.railVisible, `${width}px visible horizontal rail: ${JSON.stringify(initial)}`)
      assert.ok(Math.abs(initial.stickyLeft - initial.tableLeft) <= 1, `${width}px initial sticky identity: ${JSON.stringify(initial)}`)
      assert.ok(initial.documentScrollWidth <= initial.clientWidth, `${width}px relation document overflow: ${JSON.stringify(initial)}`)

      await cdp.evaluate(`(() => { const body = document.querySelector('[data-testid="pg-tables-table"] .entity-scroll'); body.focus(); body.scrollLeft = body.scrollWidth })()`)
      await cdp.waitFor(`(() => {
        const body = document.querySelector('[data-testid="pg-tables-table"] .entity-scroll')
        return body.scrollLeft >= body.scrollWidth - body.clientWidth - 1
      })()`, `${width}px rightmost table column`)
      const end = await cdp.evaluate(`(() => {
        const table = document.querySelector('[data-testid="pg-tables-table"]')
        const body = table.querySelector('.entity-scroll')
        const cells = table.querySelectorAll('.entity-header-cell')
        const first = cells[0].getBoundingClientRect()
        const last = cells[cells.length - 1].getBoundingClientRect()
        const viewport = body.getBoundingClientRect()
        return { activeRail: document.activeElement === body, firstLeft: first.left, lastRight: last.right, viewportLeft: viewport.left, viewportRight: viewport.left + body.clientWidth }
      })()`)
      assert.equal(end.activeRail, true, `${width}px focused horizontal rail`)
      assert.ok(Math.abs(end.firstLeft - end.viewportLeft) <= 1, `${width}px sticky identity after horizontal scroll: ${JSON.stringify(end)}`)
      const endGutter = end.viewportRight - end.lastRight
      assert.ok(endGutter >= 7 && endGutter <= 9, `${width}px stable rightmost-column gutter: ${JSON.stringify({ ...end, endGutter })}`)
      await cdp.evaluate(`document.querySelector('[data-testid="pg-tables-table"] .entity-scroll').scrollLeft = 0`)
    }
    await cdp.send("Emulation.setDeviceMetricsOverride", { deviceScaleFactor: 1, height: 768, mobile: false, width: 1366 })
    await cdp.evaluate(`(() => { const body = document.querySelector('[data-testid="pg-tables-table"] .entity-scroll'); body.scrollTop = body.scrollHeight })()`)
    await cdp.waitFor(`document.querySelector('[data-testid="pg-tables-table"] [data-testid="virtual-body"]')?.style.height === "5330px"`, "the one guarded relation cursor page")
    const cursorPages = requests.filter(({ query }) => new URLSearchParams(query).get("cursor") === "viewport-page-two")
    assert.equal(cursorPages.length, 1, JSON.stringify(cursorPages))
    await cdp.evaluate(`document.querySelector('[data-testid="pg-tables-table"] .entity-scroll').scrollTop = 0`)
    await cdp.waitFor(`[...document.querySelectorAll('[data-testid="pg-tables-table"] .entity-row')].some((row) => row.getAttribute('aria-label') === 'artifact_db.public.artifact_table')`, "the first virtual relation row")

    await cdp.evaluate(`([...document.querySelectorAll('[data-testid="pg-tables-table"] .entity-row')].find((row) => row.getAttribute('aria-label') === 'artifact_db.public.artifact_table')).click()`)
    const alignedDetail = await cdp.evaluate(`(() => {
      const inspector = document.querySelector('[data-testid="inspector"]').getBoundingClientRect()
      const body = document.querySelector('.inspector-body').getBoundingClientRect()
      const detail = document.querySelector('[data-testid="pg-relation-detail"]').getBoundingClientRect()
      return { bodyBottom: body.bottom, bodyTop: body.top, detailBottom: detail.bottom, detailTop: detail.top, inspectorBottom: inspector.bottom, inspectorTop: inspector.top, viewport: innerHeight }
    })()`)
    assert.ok(alignedDetail.inspectorTop >= -1 && alignedDetail.inspectorBottom <= alignedDetail.viewport + 1
      && alignedDetail.detailTop >= alignedDetail.bodyTop - 1 && alignedDetail.detailBottom <= alignedDetail.bodyBottom + 1,
    JSON.stringify(alignedDetail))
    await cdp.evaluate(`document.querySelector('[data-testid="locale-ru"]').click()`)
    await cdp.waitFor(`document.documentElement.lang === "ru"`, "the Russian estimate labels")
    const russianEstimate = await cdp.evaluate(`(() => {
      const nodes = [...document.querySelectorAll('[data-testid="pg-relation-detail"] [title]')]
      const exact = nodes.find((node) => node.title.includes('9 007 199 254 740 993'))
      const toast = nodes.find((node) => node.title.includes('713 456'))
      const labels = [...document.querySelectorAll('[data-testid="pg-relation-detail"] dt')].map((node) => node.textContent.trim())
      return { exact: exact?.title ?? null, labels, toast: toast?.textContent ?? null, toastExact: toast?.title ?? null }
    })()`)
    assert.equal(russianEstimate.exact, "≈9 007 199 254 740 993 строки")
    assert.equal(russianEstimate.toast, "≈713 тыс. строк")
    assert.equal(russianEstimate.toastExact, "≈713 456 строк")
    assert.equal(russianEstimate.labels.filter((label) => /buffer|blks/i.test(label)).some((label) => /[А-Яа-яЁё]/u.test(label)), false)
    await cdp.evaluate(`document.querySelector('[data-testid="locale-en"]').click()`)
    await cdp.waitFor(`document.documentElement.lang === "en"`, "the English estimate restore")
    await cdp.evaluate(`document.querySelector('[data-testid="column-mode"]')?.click()`)
    relationMode = "single"
    await cdp.waitFor(`document.querySelector('[data-testid="pg-relation-link"]') !== null`, "the table-to-index link")
    await cdp.evaluate(`document.querySelector('[data-testid="pg-relation-link"]').click()`)
    await cdp.waitFor(`location.search.includes("view=pg.indexes") && location.search.includes("datid=42") && location.search.includes("relid=73")`, "numeric table identity in index navigation")
    await cdp.waitFor(`document.querySelector('[data-testid="pg-indexes-table"] .entity-row')?.textContent.includes("artifact_index") === true`, "the linked index row")
    const linkedScope = await cdp.evaluate(`document.querySelector('[data-testid="pg-indexes-table"] [data-testid="table-status"]').textContent`)
    assert.match(linkedScope, /artifact_db · artifact_table/)
    assert.doesNotMatch(linkedScope, /\b(?:42|73)\b|\bOID\b/)

    const indexRow = await cdp.evaluate(`document.querySelector('[data-testid="pg-indexes-table"] .entity-row').textContent`)
    assert.match(indexRow, /artifact_db/)
    assert.match(indexRow, /public/)
    assert.match(indexRow, /artifact_table/)
    assert.match(indexRow, /artifact_index/)
    const indexPresentation = await cdp.evaluate(`(() => ({
      cells: [...document.querySelectorAll('[data-testid="pg-indexes-table"] .entity-row [role="cell"]')].map((cell) => cell.textContent),
      headers: [...document.querySelectorAll('[data-testid="pg-indexes-table"] [role="columnheader"]')].map((header) => header.textContent),
    }))()`)
    for (const oid of ["42", "73", "74"]) assert.equal(indexPresentation.cells.includes(oid), false)
    assert.doesNotMatch(indexPresentation.headers.join(" "), /Database ID|Table OID|Index OID/)
    await cdp.evaluate(`document.querySelector('[data-testid="pg-indexes-table"] .entity-row').click()`)
    await cdp.waitFor(`document.querySelector('[data-testid="pg-exact-indexdef"]')?.textContent.includes("CREATE UNIQUE INDEX artifact_index") === true`, "the exact index definition")
    assert.ok(requests.some(({ query }) => query.includes("row_ordinal=8") && !query.includes("text=")))
    const indexDetail = await cdp.evaluate(`(() => ({
      compactRows: document.querySelectorAll('[data-testid="pg-relation-detail"] dl > .detail-row').length,
      html: document.querySelector('[data-testid="pg-relation-detail"]')?.outerHTML ?? null,
      labels: [...document.querySelectorAll('[data-testid="pg-relation-detail"] dt')].map((label) => label.textContent),
      values: [...document.querySelectorAll('[data-testid="pg-relation-detail"] dd')].map((value) => value.textContent),
    }))()`)
    assert.ok(indexDetail.compactRows > 0, indexDetail.html)
    assert.doesNotMatch(indexDetail.labels.join(" "), /Database ID|Table OID|Index OID/)
    for (const oid of ["42", "73", "74"]) assert.equal(indexDetail.values.includes(oid), false)
    await cdp.evaluate(`document.querySelector(".inspector-close").click()`)
    relationMode = "short"
    await cdp.evaluate(`([...document.querySelectorAll('[data-testid="pg-relation-lenses"] button')].find((button) => button.textContent === "State")).click()`)
    await cdp.waitFor(`document.querySelector('[data-testid="pg-indexes-table"] [data-testid="virtual-body"]')?.style.height === "78px"`, "the short relation set")
    const shortTable = await cdp.evaluate(`(() => {
      const body = document.querySelector('[data-testid="pg-indexes-table"] .entity-scroll')
      const bounds = body.getBoundingClientRect()
      const header = document.querySelector('[data-testid="pg-indexes-table"] .entity-head').getBoundingClientRect()
      return {
        axis: body.dataset.scrollAxis,
        bottom: bounds.bottom,
        clientHeight: body.clientHeight,
        height: bounds.height,
        overflowY: getComputedStyle(body).overflowY,
        railHeight: body.offsetHeight - body.clientHeight,
        rows: document.querySelectorAll('[data-testid="pg-indexes-table"] .entity-row').length,
        scrollHeight: body.scrollHeight,
        verticalOwner: body.scrollHeight > body.clientHeight + 1,
        viewportHeight: document.documentElement.clientHeight,
        header: header.height,
        virtual: document.querySelector('[data-testid="pg-indexes-table"] [data-testid="virtual-body"]').getBoundingClientRect().height,
      }
    })()`)
    assert.equal(shortTable.rows, 3)
    assert.equal(shortTable.virtual, 78)
    assert.equal(shortTable.axis, "horizontal")
    assert.equal(shortTable.overflowY, "hidden")
    assert.equal(shortTable.verticalOwner, false)
    assert.ok(shortTable.scrollHeight <= shortTable.clientHeight + 1, JSON.stringify(shortTable))
    assert.ok(Math.abs(shortTable.height - shortTable.header - shortTable.virtual - shortTable.railHeight) <= 1, JSON.stringify(shortTable))
    assert.ok(shortTable.bottom <= shortTable.viewportHeight + 1, JSON.stringify(shortTable))

    const beforeOidSearch = requests.length
    await cdp.evaluate(`(() => {
      const input = document.querySelector('[data-testid="table-filter"]')
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value").set.call(input, "74")
      input.dispatchEvent(new Event("input", { bubbles: true }))
      input.form.requestSubmit()
    })()`)
    await delay(700)
    const oidSearchRequest = requests.slice(beforeOidSearch).find(({ query }) => query.includes("section=pg_stat_user_indexes") && query.includes("search=74"))
    assert.notEqual(oidSearchRequest, undefined, JSON.stringify(requests.slice(beforeOidSearch), null, 2))
    const oidSearchQuery = new URLSearchParams(oidSearchRequest.query)
    assert.equal(oidSearchQuery.get("where.datid"), "42")
    assert.equal(oidSearchQuery.get("where.relid"), "73")
    for (const field of ["datid", "relid", "indexrelid"]) assert.equal(oidSearchQuery.getAll("field").includes(field), true, field)
    await cdp.evaluate(`(() => {
      const input = document.querySelector('[data-testid="table-filter"]')
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value").set.call(input, "")
      input.dispatchEvent(new Event("input", { bubbles: true }))
      input.form.requestSubmit()
    })()`)
    await delay(400)

    const clickRelation = async (label) => {
      await cdp.evaluate(`([...document.querySelectorAll(".workspace .lensbar button")].find((button) => button.textContent === ${JSON.stringify(label)})).click()`)
    }
    await clickRelation("Schemas")
    await cdp.waitFor(`location.search.includes("level=schema") && document.querySelector('[data-testid="pg-indexes-table"] .entity-row') !== null`, "schema level")
    await clickRelation("Databases")
    await cdp.waitFor(`location.search.includes("level=database") && document.querySelector('[data-testid="pg-indexes-table"] .entity-row') !== null`, "database level")
    const databasePresentation = await cdp.evaluate(`(() => ({
      cells: [...document.querySelectorAll('[data-testid="pg-indexes-table"] .entity-row [role="cell"]')].map((cell) => cell.textContent),
      headers: [...document.querySelectorAll('[data-testid="pg-indexes-table"] [role="columnheader"]')].map((header) => header.textContent),
    }))()`)
    assert.equal(databasePresentation.cells.includes("42"), false)
    assert.doesNotMatch(databasePresentation.headers.join(" "), /Database ID|Table OID|Index OID/)
    await cdp.evaluate("history.back()")
    await cdp.waitFor(`location.search.includes("level=schema") && document.querySelector('[data-testid="pg-indexes-table"] .entity-row') !== null`, "schema level restored by browser back")
    await clickRelation("Databases")
    await cdp.waitFor(`location.search.includes("level=database") && document.querySelector('[data-testid="pg-indexes-table"] .entity-row') !== null`, "database rollup restored")
    await cdp.evaluate(`document.querySelector('[data-testid="pg-indexes-table"] .entity-row').click()`)
    await cdp.waitFor(`document.querySelector('[data-testid="pg-relation-drill"]') !== null`, "explicit rollup drill action")
    assert.ok(await cdp.evaluate(`document.querySelectorAll('[data-testid="pg-relation-detail"] dl > .detail-row').length > 0`))
    await cdp.evaluate(`document.querySelector('[data-testid="pg-relation-drill"]').click()`)
    await cdp.waitFor(`location.search.includes("level=schema") && location.search.includes("datid=42")`, "database-scoped schema drill")
    await cdp.evaluate(`([...document.querySelectorAll(".workspace .lensbar button")].find((button) => button.textContent === "All")).click()`)
    await cdp.waitFor(`!location.search.includes("level=") && !location.search.includes("datid=")`, "reset to all index objects")

    await cdp.evaluate(`([...document.querySelectorAll('[data-testid="pg-relation-lenses"] button')].find((button) => button.textContent === "State")).click()`)
    await clickRelation("Databases")
    await cdp.waitFor(`document.querySelector('[data-testid="pg-indexes-table"] .entity-row')?.textContent.includes("363") === true`, "categorical index counts")
    const englishCounts = await cdp.evaluate(`document.querySelector('[data-testid="pg-indexes-table"] .entity-row').textContent`)
    assert.doesNotMatch(englishCounts, /(?:363|223|111|0)\/s/)
    await cdp.evaluate(`([...document.querySelectorAll('[data-testid="pg-relation-lenses"] button')].find((button) => button.textContent === "Usage")).click()`)
    await cdp.waitFor(`document.querySelector('[data-testid="pg-indexes-table"] .entity-row')?.textContent.includes("3/s") === true`, "exact English rate unit")
    await cdp.evaluate(`document.querySelector('[data-testid="locale-ru"]').click()`)
    await cdp.waitFor(`document.querySelector('[data-testid="pg-indexes-table"] .entity-row')?.textContent.includes("3/с") === true`, "exact Russian rate unit")
    await cdp.evaluate(`([...document.querySelectorAll('[data-testid="pg-relation-lenses"] button')].find((button) => button.textContent === "State")).click()`)
    await cdp.waitFor(`document.querySelector('[data-testid="pg-indexes-table"] .entity-row')?.textContent.includes("363") === true`, "Russian categorical counts")
    const russianCounts = await cdp.evaluate(`document.querySelector('[data-testid="pg-indexes-table"] .entity-row').textContent`)
    assert.doesNotMatch(russianCounts, /(?:363|223|111|0)\/с/)
    for (const [width, height] of [[1920, 1080], [1366, 768], [1024, 768]]) {
      await cdp.send("Emulation.setDeviceMetricsOverride", { deviceScaleFactor: 1, height, mobile: false, width })
      await cdp.evaluate("document.fonts.ready.then(() => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))))")
      const size = await cdp.evaluate(`({ clientWidth: document.documentElement.clientWidth, scrollWidth: document.documentElement.scrollWidth })`)
      assert.ok(size.scrollWidth <= size.clientWidth, `${width}px relation overflow: ${JSON.stringify(size)}`)
    }
    await cdp.evaluate(`([...document.querySelectorAll('.source-tabs button')].find((button) => button.textContent.trim() === 'Host')).click(); document.querySelector('[data-testid="locale-ru"]').click()`)
    await cdp.waitFor(`document.querySelector(".system-main") !== null`, "the host workspace")
    await cdp.evaluate(`([...document.querySelectorAll('.source-tabs button')].find((button) => button.textContent.trim() === 'Host')).click()`)
    await systemPage
    await cdp.waitFor(`document.querySelector('[data-testid="cursor-behind"]') !== null`, "the crowded Russian loading bar")
    for (const [width, height] of [[1920, 1080], [1366, 768], [1024, 768]]) {
      await cdp.send("Emulation.setDeviceMetricsOverride", { deviceScaleFactor: 1, height, mobile: false, width })
      await cdp.evaluate("document.fonts.ready.then(() => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))))")
      const size = await cdp.evaluate(`(() => {
        const clientWidth = document.documentElement.clientWidth
        const dataTime = document.querySelector('[data-testid="cursor-time"]').getBoundingClientRect()
        const spinner = document.querySelector('[data-testid="cursor-behind"] .loading-ring').getBoundingClientRect()
        const overflow = [...document.querySelectorAll("body *")].flatMap((node) => {
          const rect = node.getBoundingClientRect()
          return rect.right > clientWidth + 0.5 ? [{ className: node.className, right: rect.right, tag: node.tagName }] : []
        }).slice(0, 8)
        return { clientWidth, overflow, scrollWidth: document.documentElement.scrollWidth, time: dataTime.toJSON(), status: spinner.toJSON(), statusClear: spinner.right <= dataTime.left + 1 || spinner.left >= dataTime.right - 1 || spinner.bottom <= dataTime.top + 1 || spinner.top >= dataTime.bottom - 1 }
      })()`)
      assert.ok(size.scrollWidth <= size.clientWidth, `${width}px document overflow: ${JSON.stringify(size)}`)
      assert.ok(size.statusClear, `${width}px cursor status does not overlap the pinned time: ${JSON.stringify(size)}`)
    }
    ndjson(heldSystemPage, systemSnapshotRecords())
    heldSystemPage = null
    await cdp.evaluate(`document.querySelector('[data-testid="locale-en"]').click()`)

    await cdp.evaluate(`([...document.querySelectorAll(".source-tabs button")].find((button) => button.textContent === "Events")).click()`)
    await cdp.waitFor(`document.querySelector('[data-testid="event-mark"] button') !== null`, "the statement finding")
    await cdp.evaluate(`document.querySelector('[data-testid="locale-ru"]').click()`)
    await cdp.send("Emulation.setDeviceMetricsOverride", { deviceScaleFactor: 1, height: 800, mobile: false, width: 360 })
    await settleLayout(cdp)
    // Below 520px the form lives in a panel; the search itself is unchanged.
    assert.equal(await cdp.evaluate(`getComputedStyle(document.querySelector('[data-testid="events-console"] input[type="search"]').closest('form')).display`), "none", "the phone folds the form into a button")
    await cdp.evaluate(`document.querySelector('[data-testid="mobile-search-open"]').click()`)
    await cdp.waitFor(`document.querySelector('[data-testid="mobile-search-head"]') !== null`, "the phone search panel")
    await settleLayout(cdp)
    const eventSearch = await cdp.evaluate(`(() => {
      const input = document.querySelector('[data-testid="events-console"] input[type="search"]')
      const label = input.closest('label')
      const icon = label.querySelector('svg')
      const box = (node) => { const value = node.getBoundingClientRect(); return { left: value.left, right: value.right, width: value.width } }
      return { client: document.documentElement.clientWidth, icon: box(icon), input: box(input), label: box(label), nav: [...document.querySelectorAll('.source-tabs button')].map((button) => button.textContent), placeholder: input.placeholder, scroll: document.documentElement.scrollWidth }
    })()`)
    assert.deepEqual(eventSearch.nav, ["Host", "Processes", "PostgreSQL", "Events"])
    assert.equal(eventSearch.placeholder, "Текст или field:value AND size>100MB")
    assert.ok(eventSearch.icon.right <= eventSearch.input.left + 1, JSON.stringify(eventSearch))
    assert.ok(eventSearch.label.left >= -1 && eventSearch.label.right <= eventSearch.client + 1 && eventSearch.scroll <= eventSearch.client, JSON.stringify(eventSearch))
    await cdp.evaluate(`document.querySelector('[data-testid="events-console"] [aria-label="Синтаксис и поля поиска"]').click()`)
    await cdp.waitFor(`document.querySelector('[data-testid="search-help"] [role="dialog"]') !== null`, "the narrow RU search help")
    const searchHelp = await cdp.evaluate(`(() => {
      const overlay = document.querySelector('[data-testid="search-help"]')
      const dialog = overlay.querySelector('[role="dialog"]')
      const bounds = dialog.getBoundingClientRect()
      return {
        active: document.activeElement?.getAttribute("aria-label") ?? "",
        ariaModal: dialog.getAttribute("aria-modal"),
        fields: dialog.textContent,
        left: bounds.left, right: bounds.right,
        viewport: document.documentElement.clientWidth,
        scroll: document.documentElement.scrollWidth,
      }
    })()`)
    assert.equal(searchHelp.ariaModal, "true")
    assert.match(searchHelp.active, /Закрыть/)
    assert.match(searchHelp.fields, /kind/)
    assert.match(searchHelp.fields, /source/)
    assert.match(searchHelp.fields, /category/)
    assert.doesNotMatch(searchHelp.fields, /queryid_stat_statements|planid|relname/)
    assert.ok(searchHelp.left >= -1 && searchHelp.right <= searchHelp.viewport + 1 && searchHelp.scroll <= searchHelp.viewport, JSON.stringify(searchHelp))
    await cdp.send("Input.dispatchKeyEvent", { type: "keyDown", key: "Escape", code: "Escape", windowsVirtualKeyCode: 27 })
    await cdp.send("Input.dispatchKeyEvent", { type: "keyUp", key: "Escape", code: "Escape", windowsVirtualKeyCode: 27 })
    await cdp.waitFor(`document.querySelector('[data-testid="search-help"]') === null`, "search help closed by Escape")
    assert.equal(await cdp.evaluate(`document.activeElement?.getAttribute("aria-label")`), "Синтаксис и поля поиска")
    await assertSearchControlContained(cdp, "Events search")
    await cdp.evaluate(`document.querySelector('[data-testid="mobile-search-head"] button').click()`)
    await cdp.waitFor(`document.querySelector('[data-testid="mobile-search-head"]') === null`, "the phone search panel closed")
    await cdp.evaluate(`document.querySelector('[data-testid="locale-en"]').click()`)
    await cdp.send("Emulation.setDeviceMetricsOverride", { deviceScaleFactor: 1, height: 768, mobile: false, width: 1366 })
    await cdp.evaluate(`document.querySelector('[data-testid="event-mark"] > button').click()`)
    await cdp.waitFor(`document.querySelector('[data-testid="event-mark-crossing"]') !== null`, "the grouped crossings of one mark")
    await cdp.evaluate(`document.querySelector('[data-testid="event-mark-crossing"]').click()`)
    await cdp.waitFor(`document.querySelector('[data-testid="entity-context-filter"]') !== null`, "the exact statement context")
    await contextPage
    const preview = await cdp.evaluate(`(() => ({
      activity: document.querySelector('[data-testid="activity-pg_stat_statements"]') !== null,
      checkbox: document.querySelector('[data-testid="statement-monitor-scope"] input')?.checked,
      chip: document.querySelector('[data-testid="entity-context-filter"]')?.textContent ?? "",
      detail: document.querySelector(".pg-detail") !== null,
      row: document.querySelector('[data-testid="pg-statements-table"] .entity-row')?.textContent ?? "",
      search: document.querySelector('[data-testid="table-filter"]')?.getAttribute("aria-label") ?? "",
      locked: document.querySelector('[data-testid="statement-monitor-scope"] input')?.disabled,
      forced: document.querySelector('[data-testid="statement-monitor-scope"]')?.dataset.forced,
      status: document.querySelector('[data-testid="pg-statements-table"] [data-testid="table-status"]')?.textContent ?? "",
    }))()`)
    // An entity context widens the scope to every statement: the control is checked and locked, the ledger stays.
    assert.equal(preview.activity, true)
    assert.equal(preview.checkbox, true)
    assert.equal(preview.locked, true)
    assert.equal(preview.forced, "true")
    assert.match(preview.chip, /Query ID 9007199254740991 · operators · reporterShow all/)
    assert.doesNotMatch(preview.chip, /queryid=|userid=|dbid=|toplevel=/)
    assert.match(preview.row, /select artifact_exact_context/)
    assert.match(preview.search, /Search rows/)
    assert.match(preview.status, /Loading rows/)
    assert.match(preview.status, /Previous rows remain visible/)
    assert.doesNotMatch(preview.status, /Loaded 0 of 0/)
    assert.equal(preview.detail, false)

    ndjson(heldContextPage, statementRecords(true))
    heldContextPage = null
    await cdp.waitFor(
      `document.querySelector('[data-testid="pg-statements-table"] [data-testid="table-status"]')?.textContent.includes("Loaded 1 of 1") === true`,
      "the settled identity-filtered page count",
    )
    const identityRequest = requests.find(({ query }) => query.includes("where.queryid=") && query.includes("page_size=200"))
    assert.notEqual(identityRequest, undefined, JSON.stringify(requests.map(({ query }) => query), null, 2))
    const identityQuery = new URLSearchParams(identityRequest.query)
    assert.equal(identityQuery.get("where.queryid"), "9007199254740991")
    assert.equal(identityQuery.get("where.userid"), "10")
    assert.equal(identityQuery.get("where.dbid"), "20")
    assert.equal(identityQuery.get("where.toplevel"), "true")
    assert.equal(identityQuery.get("type_id"), "1002003")
    assert.equal(identityQuery.get("page_size"), "200")
    const exactRequest = requests.find(({ query }) => query.includes("row_ordinal=91"))
    assert.notEqual(exactRequest, undefined)
    assert.equal(new URLSearchParams(exactRequest.query).has("page_size"), false)
    await delay(600)
    assert.equal(requests.filter(({ query }) => query.includes("where.queryid=") && query.includes("page_size=200")).length, 1)
    await cdp.evaluate(`document.querySelector('[data-testid="pg-statements-table"] .entity-row').click()`)
    await cdp.waitFor(`document.querySelector(".pg-detail") !== null`, "detail after explicit row selection")
    await cdp.evaluate(`document.querySelector(".inspector-close").click(); document.querySelector('[data-testid="entity-context-filter"] button').click()`)
    await cdp.waitFor(`document.querySelector('[data-testid="pg-statements-table"] [data-testid="table-status"]')?.textContent.includes("Loaded 50 of 4,807") === true`, "the paged full statement set")
    await cdp.waitFor(`document.querySelector('[data-testid="table-paging"]') !== null`, "active statement paging")
    const pagedScope = await cdp.evaluate(`(() => ({
      activity: document.querySelector('[data-testid="activity-pg_stat_statements"]') !== null,
      checked: document.querySelector('[data-testid="statement-monitor-scope"] input')?.checked,
      count: document.querySelector('[data-testid="statement-monitor-count"]')?.textContent,
      paging: document.querySelector('[data-testid="table-paging"] button')?.disabled,
      status: document.querySelector('[data-testid="pg-statements-table"] [data-testid="table-status"]')?.textContent ?? "",
      virtualHeight: document.querySelector('[data-testid="pg-statements-table"] [data-testid="virtual-body"]')?.style.height,
    }))()`)
    // Without a context the default workload scope returns; the page holds 50 application rows and reports one hidden.
    assert.deepEqual(pagedScope, {
      activity: true, checked: false, count: "hidden: 1", paging: false,
      status: pagedScope.status, virtualHeight: "1300px",
    })
    assert.match(pagedScope.status, /Loaded 50 of 4,807/)

    const invalidSearchStart = requests.length
    const lastValidRows = await cdp.evaluate(`(() => ({
      first: document.querySelector('[data-testid="pg-statements-table"] .entity-row')?.textContent ?? "",
      status: document.querySelector('[data-testid="pg-statements-table"] [data-testid="table-status"]')?.textContent ?? "",
    }))()`)
    await cdp.evaluate(`(() => {
      const input = document.querySelector('[data-testid="table-filter"]')
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value").set.call(input, "query_id:9007199254740991 AND taname:orders")
      input.dispatchEvent(new InputEvent("input", { bubbles: true, data: "query_id:9007199254740991 AND taname:orders", inputType: "insertFromPaste" }))
      input.form.requestSubmit()
    })()`)
    await cdp.waitFor(`document.querySelector('[data-testid="search-error"] mark')?.textContent === "taname"`, "the exact invalid selector span")
    const invalidSearch = await cdp.evaluate(`(() => ({
      error: document.querySelector('[data-testid="search-error"]')?.textContent ?? "",
      first: document.querySelector('[data-testid="pg-statements-table"] .entity-row')?.textContent ?? "",
      invalid: document.querySelector('[data-testid="table-filter"]')?.getAttribute("aria-invalid"),
      status: document.querySelector('[data-testid="pg-statements-table"] [data-testid="table-status"]')?.textContent ?? "",
      url: new URL(location.href).searchParams.get("find"),
    }))()`)
    assert.match(invalidSearch.error, /Unknown field “taname”/)
    assert.equal(invalidSearch.invalid, "true")
    assert.deepEqual({ first: invalidSearch.first, status: invalidSearch.status }, lastValidRows)
    assert.equal(invalidSearch.url, null)
    assert.equal(requests.slice(invalidSearchStart).some(({ query }) => query.includes("taname")), false)

    const quantitativeSearch = "exec_time_rate>500ms/s AND call_rate>1/s"
    await cdp.evaluate('(() => { const input = document.querySelector("[data-testid=table-filter]"); Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value").set.call(input, "exec_time_rate>500ms/s AND call_rate>1/s"); input.dispatchEvent(new InputEvent("input", { bubbles: true, inputType: "insertFromPaste" })); input.form.requestSubmit() })()')
    await cdp.waitFor('new URL(location.href).searchParams.get("find") === "exec_time_rate>500ms/s AND call_rate>1/s" && document.querySelectorAll("[data-testid=search-chips] button").length === 2', "quantitative statement chips")
    assert.deepEqual(await cdp.evaluate(`(() => ({
      activity: document.querySelector('[data-testid="activity-pg_stat_statements"]') !== null,
      checkbox: document.querySelector('[data-testid="statement-monitor-scope"] input')?.checked,
      forced: document.querySelector('[data-testid="statement-monitor-scope"]')?.dataset.forced,
    }))()`), { activity: true, checkbox: true, forced: "true" })
    const quantitativeState = await cdp.evaluate('(() => ({ aria: document.querySelector("[data-testid=search-chips]")?.getAttribute("aria-label") ?? "", fields: [...document.querySelectorAll("[data-testid=search-chips] strong")].map((field) => field.textContent), text: document.querySelector("[data-testid=search-chips]")?.textContent ?? "" }))()')
    assert.deepEqual(quantitativeState.fields, ["Execution time/s", "Calls/s"])
    assert.match(quantitativeState.text, /> 500 ms\/sANDCalls\/s · > 1 \/s/)
    assert.match(quantitativeState.aria, /exec_time_rate>500ms\/s AND call_rate>1\/s/)
    await waitForRequests(() => requests.some(({ query }) => new URLSearchParams(query).get("search") === quantitativeSearch))

    const unitErrorStart = requests.length
    await cdp.evaluate('(() => { const input = document.querySelector("[data-testid=table-filter]"); Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value").set.call(input, "exec_time_rate>500ms"); input.dispatchEvent(new InputEvent("input", { bubbles: true, inputType: "insertFromPaste" })); input.form.requestSubmit() })()')
    await cdp.waitFor('document.querySelector("[data-testid=search-error]")?.textContent.includes("not valid for this field") === true', "duration-rate unit error")
    assert.equal(await cdp.evaluate('new URL(location.href).searchParams.get("find")'), quantitativeSearch)
    assert.equal(requests.slice(unitErrorStart).some(({ query }) => new URLSearchParams(query).get("search") === "exec_time_rate>500ms"), false)

    for (const locale of ["en", "ru"]) {
      await cdp.evaluate('document.querySelector("[data-testid=locale-' + locale + ']").click()')
      await cdp.waitFor('document.documentElement.lang === "' + locale + '"', locale + " quantitative help locale")
      for (const width of [360, 800, 1280]) {
        await cdp.send("Emulation.setDeviceMetricsOverride", { deviceScaleFactor: 1, height: 800, mobile: false, width })
        const helpLabel = locale === "en" ? "Search syntax and fields" : "Синтаксис и поля поиска"
        await cdp.waitFor(`document.querySelector('[aria-label="${helpLabel}"]') !== null`, locale + " quantitative help trigger at " + width)
        await cdp.evaluate(`document.querySelector('[aria-label="${helpLabel}"]').click()`)
        await cdp.waitFor('document.querySelector("[data-testid=search-help]") !== null', locale + " quantitative help at " + width)
        const help = await cdp.evaluate('(() => { const dialog = document.querySelector("[data-testid=search-help] [role=dialog]"); const bounds = dialog.getBoundingClientRect(); return { fields: dialog.textContent, left: bounds.left, right: bounds.right, scroll: document.documentElement.scrollWidth, viewport: document.documentElement.clientWidth } })()')
        assert.match(help.fields, /exec_time_rate/)
        assert.match(help.fields, /wal_rate/)
        assert.doesNotMatch(help.fields, /cpu_cores|rmem_kb|total_exec_time|shared_blks_read/)
        assert.ok(help.left >= -1 && help.right <= help.viewport + 1 && help.scroll <= help.viewport, locale + " " + width + ": " + JSON.stringify(help))
        await cdp.send("Input.dispatchKeyEvent", { type: "keyDown", key: "Escape", code: "Escape", windowsVirtualKeyCode: 27 })
        await cdp.send("Input.dispatchKeyEvent", { type: "keyUp", key: "Escape", code: "Escape", windowsVirtualKeyCode: 27 })
        await cdp.waitFor('document.querySelector("[data-testid=search-help]") === null', locale + " quantitative help close at " + width)
      }
    }
    await cdp.evaluate('document.querySelector("[data-testid=locale-en]").click()')
    await cdp.send("Emulation.setDeviceMetricsOverride", { deviceScaleFactor: 1, height: 768, mobile: false, width: 1366 })

    await cdp.evaluate(`(() => {
      const input = document.querySelector('[data-testid="table-filter"]')
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value").set.call(input, "(query_id:9007199254740991 or db:operators) and role:reporter")
      input.dispatchEvent(new InputEvent("input", { bubbles: true, data: "(query_id:9007199254740991 or db:operators) and role:reporter", inputType: "insertFromPaste" }))
      input.form.requestSubmit()
    })()`)
    await cdp.waitFor(`new URL(location.href).searchParams.get("find") === "(query_id:9007199254740991 OR database:operators) AND role:reporter" && document.querySelectorAll('[data-testid="search-chips"] button').length === 3`, "canonical pasted boolean search chips")
    const canonicalSearchState = await cdp.evaluate(`(() => ({
      accessible: document.querySelector('[data-testid="search-chips"]').getAttribute("aria-label"),
      input: document.querySelector('[data-testid="table-filter"]').value,
      labels: [...document.querySelectorAll('[data-testid="search-chips"] button')].map((button) => button.getAttribute("aria-label")),
      text: document.querySelector('[data-testid="search-chips"]').textContent,
    }))()`)
    assert.equal(canonicalSearchState.input, "(query_id:9007199254740991 OR database:operators) AND role:reporter")
    assert.match(canonicalSearchState.accessible, /Applied search filters: \(query_id:9007199254740991 OR database:operators\) AND role:reporter/)
    assert.match(canonicalSearchState.text, /\(query_id: 9007199254740991ORdatabase: operators\)ANDrole: reporter/)
    assert.deepEqual(canonicalSearchState.labels, [
      "Remove query_id: 9007199254740991",
      "Remove database: operators",
      "Remove role: reporter",
    ])
    await cdp.evaluate(`(() => {
      Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText: async (text) => { window.__copiedSearch = text } } })
      document.querySelector('[aria-label="Search syntax and fields"]').click()
    })()`)
    await cdp.waitFor(`document.querySelector('[data-testid="search-help"]') !== null`, "boolean search help")
    const copiedExample = await cdp.evaluate(`(() => {
      const button = [...document.querySelectorAll('[data-testid="search-help"] button')].find((candidate) => candidate.querySelector("code") !== null)
      button.click()
      return button.textContent
    })()`)
    assert.equal(await cdp.evaluate(`window.__copiedSearch ?? ""`), copiedExample)
    await cdp.send("Input.dispatchKeyEvent", { type: "keyDown", key: "Escape", code: "Escape", windowsVirtualKeyCode: 27 })
    await cdp.send("Input.dispatchKeyEvent", { type: "keyUp", key: "Escape", code: "Escape", windowsVirtualKeyCode: 27 })
    await cdp.waitFor(`document.querySelector('[data-testid="search-help"]') === null`, "boolean search help closed")
    await cdp.evaluate(`document.querySelector('[data-testid="search-chips"] button').focus()`)
    await cdp.send("Input.dispatchKeyEvent", { type: "keyDown", key: " ", code: "Space", windowsVirtualKeyCode: 32 })
    await cdp.send("Input.dispatchKeyEvent", { type: "keyUp", key: " ", code: "Space", windowsVirtualKeyCode: 32 })
    await cdp.waitFor(`new URL(location.href).searchParams.get("find") === "database:operators AND role:reporter"`, "keyboard chip removal")
    await cdp.evaluate(`history.back()`)
    await cdp.waitFor(`new URL(location.href).searchParams.get("find") === "(query_id:9007199254740991 OR database:operators) AND role:reporter" && document.querySelectorAll('[data-testid="search-chips"] button').length === 3`, "Back restores the canonical boolean search")
    await cdp.evaluate(`history.forward()`)
    await cdp.waitFor(`new URL(location.href).searchParams.get("find") === "database:operators AND role:reporter" && document.querySelectorAll('[data-testid="search-chips"] button').length === 2`, "Forward restores the removed boolean chip")
    await cdp.evaluate(`document.querySelector('[aria-label="Clear the filter"]').click()`)
    await cdp.waitFor(`new URL(location.href).searchParams.get("find") === null && document.querySelector('[data-testid="search-chips"]') === null`, "clear restores ordinary rows")
    await cdp.waitFor(`document.querySelector('[data-testid="pg-statements-table"] [data-testid="table-status"]')?.textContent.includes("Loaded 50 of 4,807") === true`, "the search-clear page")

    await cdp.evaluate(`(() => {
      const row = [...document.querySelectorAll('[data-testid="pg-statements-table"] .entity-row')]
        .find((candidate) => candidate.querySelector('[data-field="query"]')?.textContent.includes("select artifact_page_1"))
      if (!(row instanceof HTMLElement)) throw new Error("workload Statement row is missing")
      row.click()
    })()`)
    await cdp.waitFor(`document.querySelector(".pg-detail") !== null`, "detail beside active paging")
    await cdp.evaluate(`document.querySelector('[data-testid="pg-statement-related-plans"]').click()`)
    await cdp.waitFor(`new URL(location.href).searchParams.get("view") === "pg.plans" && new URL(location.href).searchParams.get("find") === "database:operators AND role:reporter AND query_id:9007199254740990"`, "Statement opens every matching Plan through public search")
    await waitForRequests(() => requests.some(({ query }) => new URLSearchParams(query).get("search") === "database:operators AND role:reporter AND query_id:9007199254740990"))
    await cdp.evaluate(`history.back()`)
    await cdp.waitFor(`new URL(location.href).searchParams.get("view") === "pg.statements" && document.querySelector(".pg-detail") !== null`, "Back restores Statement detail")
    await assertDetailRowsDoNotOverlap(cdp, "Statement exact ID detail")
    for (const [width, height] of [[1920, 1080], [1366, 768], [1024, 768]]) {
      await cdp.send("Emulation.setDeviceMetricsOverride", { deviceScaleFactor: 1, height, mobile: false, width })
      await cdp.evaluate("document.fonts.ready.then(() => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))))")
      const placement = await cdp.evaluate(`(() => {
        const layout = document.querySelector('[data-testid="pg-entity-layout"]')
        const workspace = document.querySelector('.workspace').getBoundingClientRect()
        const table = layout.querySelector('[data-testid="pg-statements-table"]').getBoundingClientRect()
        const paging = layout.querySelector('[data-testid="table-paging"]').getBoundingClientRect()
        const inspector = document.querySelector('[data-testid="inspector"]').getBoundingClientRect()
        return {
          inspector: { bottom: inspector.bottom, left: inspector.left, right: inspector.right, top: inspector.top },
          paging: { bottom: paging.bottom, top: paging.top },
          table: { bottom: table.bottom },
          workspace: { bottom: workspace.bottom, left: workspace.left, right: workspace.right, top: workspace.top },
        }
      })()`)
      assert.ok(placement.inspector.top >= placement.paging.bottom - 1, `${width}px bottom Inspector follows paging: ${JSON.stringify(placement)}`)
      assert.ok(placement.inspector.left >= placement.workspace.left - 1 && placement.inspector.right <= placement.workspace.right + 1 && placement.inspector.bottom <= placement.workspace.bottom + 1, `${width}px bottom Inspector stays in workspace: ${JSON.stringify(placement)}`)
      assert.ok(placement.paging.top >= placement.table.bottom - 1, `${width}px paging below table: ${JSON.stringify(placement)}`)
    }

    await cdp.evaluate(`document.querySelector('.inspector-close').click(); ([...document.querySelectorAll('.section-bar__tabs button')].find((button) => button.textContent.includes('Plans'))).click()`)
    await cdp.waitFor(`document.querySelector('[data-testid="pg-plans-table"] .entity-row') !== null`, "the Vadv Plans row")
    const planTable = await cdp.evaluate(`(() => ({
      headers: [...document.querySelectorAll('[data-testid="pg-plans-table"] [role="columnheader"]')].map((header) => header.textContent),
      row: document.querySelector('[data-testid="pg-plans-table"] .entity-row').textContent,
    }))()`)
    assert.match(planTable.headers.join(" "), /Plan summary/)
    assert.match(planTable.headers.join(" "), /Related query ID/i)
    assert.doesNotMatch(planTable.headers.join(" "), /(?:^|\s)Query ID(?:\s|$)/)
    assert.match(planTable.row, /Merge Join.*cost=0\.85\.\.81\.42/)
    assert.equal(await cdp.evaluate(`document.querySelector('[data-testid="related-planid"]') !== null`), true)
    assert.equal(await cdp.evaluate(`document.querySelector('[data-testid="related-queryid_stat_statements"]') !== null`), true)
    await cdp.evaluate(`(() => {
      const input = document.querySelector('[data-testid="table-filter"]')
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(input, 'planning_share>20% AND call_rate>1/s')
      input.dispatchEvent(new InputEvent('input', { bubbles: true, inputType: 'insertFromPaste' }))
      input.form.requestSubmit()
    })()`)
    await cdp.waitFor(`new URL(location.href).searchParams.get("find") === "planning_share>20% AND call_rate>1/s"`, "quantitative Plans search")
    await waitForRequests(() => requests.some(({ query }) => new URLSearchParams(query).get("search") === "planning_share>20% AND call_rate>1/s"))
    assert.deepEqual(await cdp.evaluate(`[...document.querySelectorAll('[data-testid="search-chips"] strong')].map((node) => node.textContent)`), ["Planning share", "Calls/s"])
    await cdp.evaluate(`document.querySelector('[aria-label="Search syntax and fields"]').click()`)
    await cdp.waitFor(`document.querySelector('[data-testid="search-help"]') !== null`, "Plans quantitative help")
    const planHelp = await cdp.evaluate(`document.querySelector('[data-testid="search-help"]').textContent`)
    assert.match(planHelp, /slow_call_rate/)
    assert.doesNotMatch(planHelp, /wal_rate|cpu_cores|shared_blks_read/)
    await cdp.send("Input.dispatchKeyEvent", { type: "keyDown", key: "Escape", code: "Escape", windowsVirtualKeyCode: 27 })
    await cdp.send("Input.dispatchKeyEvent", { type: "keyUp", key: "Escape", code: "Escape", windowsVirtualKeyCode: 27 })
    await cdp.waitFor(`document.querySelector('[data-testid="search-help"]') === null`, "close Plans quantitative help")
    await cdp.evaluate(`document.querySelector('[aria-label="Clear the filter"]').click()`)
    await cdp.waitFor(`new URL(location.href).searchParams.get("find") === null`, "clear quantitative Plans search")
    await cdp.evaluate(`document.querySelector('[data-testid="related-planid"]').click()`)
    await cdp.waitFor(`new URL(location.href).searchParams.get("view") === "pg.plans" && new URL(location.href).searchParams.get("find") === "plan_id:77"`, "Plan ID opens the shared Plans filter")
    await cdp.evaluate(`history.back()`)
    await cdp.waitFor(`new URL(location.href).searchParams.get("view") === "pg.plans" && new URL(location.href).searchParams.get("find") === null`, "Back restores the unfiltered Plans page")
    await cdp.evaluate(`document.querySelector('[data-testid="pg-plans-table"] .entity-row').click()`)
    await cdp.waitFor(`document.querySelector('[data-testid="pg-plan-query-view"]')?.dataset.queryStatus === "ready" && document.querySelector('[data-testid="pg-text-plan"]') !== null`, "the related query and native text execution plan")
    const planDetail = await cdp.evaluate(`(() => ({
      copy: document.querySelector('[data-testid="pg-plan-view"] button')?.textContent ?? null,
      bodyCount: document.querySelectorAll('[data-testid="pg-text-plan"]').length,
      queryBodyCount: document.querySelectorAll('[data-testid="pg-plan-query-text"]').length,
      queryCopy: [...document.querySelectorAll('[data-testid="pg-plan-query-view"] button')].map((button) => button.textContent),
      queryText: [...document.querySelectorAll('[data-testid="pg-plan-query-text"] pre')].map((node) => node.textContent),
      secondaryDisclosure: document.querySelector('[data-testid="pg-plan-view"] details') !== null,
      text: document.querySelector('[data-testid="pg-text-plan"]').textContent,
      queryBeforePlan: document.querySelector('[data-testid="pg-plan-query-view"]').getBoundingClientRect().top < document.querySelector('[data-testid="pg-plan-view"]').getBoundingClientRect().top,
    }))()`)
    assert.equal(planDetail.text, VADV_TEXT_PLAN)
    assert.equal(planDetail.copy, "Copy")
    assert.equal(planDetail.bodyCount, 1)
    assert.equal(planDetail.queryBodyCount, 1)
    assert.deepEqual(planDetail.queryCopy, ["Copy"])
    assert.deepEqual(planDetail.queryText, [INLINE_QUERY_PRIMARY])
    assert.equal(planDetail.queryBeforePlan, true)
    assert.equal(planDetail.secondaryDisclosure, false)
    await cdp.evaluate(`Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText(value) { globalThis.__copiedPlanQuery = value; return Promise.resolve() } } })`)
    await cdp.evaluate(`document.querySelector('[data-testid="pg-plan-query-view"] button').click()`)
    await cdp.waitFor(`globalThis.__copiedPlanQuery === ${JSON.stringify(INLINE_QUERY_PRIMARY)}`, "the exact recorded query copy")

    for (const locale of ["en", "ru"]) {
      await cdp.evaluate(`document.querySelector('[data-testid="locale-${locale}"]').click()`)
      await cdp.waitFor(`document.documentElement.lang === ${JSON.stringify(locale)}`, `plan detail ${locale} locale`)
      for (const width of [360, 800, 1280]) {
        await cdp.send("Emulation.setDeviceMetricsOverride", { deviceScaleFactor: 1, height: width === 360 ? 640 : 800, mobile: false, width })
        await settleLayout(cdp)
        const textLayout = await cdp.evaluate(`(() => {
          const query = document.querySelector('[data-testid="pg-plan-query-view"]')
          const list = document.querySelector('[data-testid="pg-plan-query-list"]')
          const plan = document.querySelector('[data-testid="pg-plan-view"]')
          const bounds = (node) => { const rect = node.getBoundingClientRect(); return { bottom: rect.bottom, left: rect.left, right: rect.right, top: rect.top } }
          return {
            copy: [...query.querySelectorAll('button')].map((button) => button.textContent),
            labels: [query.querySelector('header strong')?.textContent, plan.querySelector('header strong')?.textContent],
            listClientHeight: list.clientHeight,
            listScrollHeight: list.scrollHeight,
            order: bounds(query).top < bounds(plan).top,
            overflow: document.documentElement.scrollWidth > document.documentElement.clientWidth,
            query: bounds(query),
            plan: bounds(plan),
            whiteSpace: getComputedStyle(query.querySelector('pre')).whiteSpace,
          }
        })()`)
        assert.deepEqual(textLayout.labels, ["Query", "Execution plan"], `${locale} ${width}px labels`)
        assert.deepEqual(textLayout.copy, ["Copy"], `${locale} ${width}px copy actions`)
        assert.equal(textLayout.order, true, `${locale} ${width}px text block order`)
        assert.equal(textLayout.whiteSpace, "pre-wrap", `${locale} ${width}px whitespace`)
        assert.ok(textLayout.listClientHeight <= 320 && textLayout.listScrollHeight > textLayout.listClientHeight, `${locale} ${width}px independent query scroll: ${JSON.stringify(textLayout)}`)
        assert.ok(textLayout.query.left >= -1 && textLayout.query.right <= width + 1 && textLayout.plan.left >= -1 && textLayout.plan.right <= width + 1, `${locale} ${width}px block bounds: ${JSON.stringify(textLayout)}`)
        assert.equal(textLayout.overflow, false, `${locale} ${width}px document overflow`)
      }
    }
    await cdp.evaluate(`document.querySelector('[data-testid="locale-en"]').click()`)
    await cdp.send("Emulation.setDeviceMetricsOverride", { deviceScaleFactor: 1, height: 768, mobile: false, width: 1366 })

    await cdp.evaluate(`document.querySelector('.inspector-close').click()`)
    const expectedQueryFailureAt = errors.length
    inlinePlanQueryMode = "error"
    await cdp.evaluate(`document.querySelector('[data-testid="pg-plans-table"] .entity-row').click()`)
    await cdp.waitFor(`document.querySelector('[data-testid="pg-plan-query-view"]')?.dataset.queryStatus === "error"`, "the related query network failure")
    assert.equal(await cdp.evaluate(`document.querySelector('[data-testid="pg-text-plan"]')?.textContent`), VADV_TEXT_PLAN)
    inlinePlanQueryMode = "ready"
    await cdp.evaluate(`document.querySelector('[data-testid="pg-plan-query-error"] button').click()`)
    await cdp.waitFor(`document.querySelector('[data-testid="pg-plan-query-view"]')?.dataset.queryStatus === "ready"`, "the related query retry")
    const expectedQueryFailures = errors.splice(expectedQueryFailureAt)
    assert.equal(expectedQueryFailures.some((message) => message.startsWith("503:") && message.includes("/snapshot?") && message.includes("query_id%3A42")), true)
    assert.equal(expectedQueryFailures.every((message) => message.startsWith("503:") || message.includes("Failed to load resource: the server responded with a status of 503")), true)

    await cdp.evaluate(`document.querySelector('.inspector-close').click()`)
    inlinePlanQueryMode = "empty"
    await cdp.evaluate(`document.querySelector('[data-testid="pg-plans-table"] .entity-row').click()`)
    await cdp.waitFor(`document.querySelector('[data-testid="pg-plan-query-view"]')?.dataset.queryStatus === "unavailable"`, "the honest related query unavailable state")
    assert.equal(await cdp.evaluate(`document.querySelector('[data-testid="pg-text-plan"]')?.textContent`), VADV_TEXT_PLAN)
    await cdp.evaluate(`document.querySelector('.inspector-close').click()`)
    inlinePlanQueryMode = "ready"
    await cdp.evaluate(`document.querySelector('[data-testid="pg-plans-table"] .entity-row').click()`)
    await cdp.waitFor(`document.querySelector('[data-testid="pg-plan-query-view"]')?.dataset.queryStatus === "ready"`, "the restored related query")
    await cdp.evaluate(`([...document.querySelectorAll('.pg-detail-head button')].find((button) => button.textContent.includes('Related statements'))).click()`)
    await cdp.waitFor(`new URL(location.href).searchParams.get("view") === "pg.statements" && new URL(location.href).searchParams.get("find") === "database:operators AND role:reporter AND query_id:42"`, "the related plan statement route")
    await cdp.waitFor(`document.querySelector('[data-testid="pg-statements-table"] .entity-row')?.textContent.includes("select from plan_navigation") === true`, "the matched last query")
    const planContext = await cdp.evaluate(`document.querySelector('[data-testid="search-chips"]').textContent`)
    assert.match(planContext, /database: operators/)
    assert.match(planContext, /role: reporter/)
    assert.match(planContext, /query_id: 42/)
    const planQueryRequest = requests.find(({ query }) => {
      const parameters = new URLSearchParams(query)
      return parameters.get("search") === "query_id:42" && parameters.get("first_match") === "1"
    })
    assert.notEqual(planQueryRequest, undefined, JSON.stringify(requests.map(({ query }) => query), null, 2))
    const planQueryParameters = new URLSearchParams(planQueryRequest.query)
    assert.equal(planQueryParameters.has("where.queryid"), false)
    assert.equal(planQueryParameters.has("where.userid"), false)
    assert.equal(planQueryParameters.has("where.dbid"), false)
    assert.equal(planQueryParameters.has("type_id"), false)
    assert.equal(planQueryParameters.has("text"), false)
    assert.equal(planQueryParameters.has("cursor"), false)
    assert.equal(planQueryParameters.get("page_size"), "1")
    assert.equal(planQueryParameters.get("at"), String(AT))
    assert.deepEqual(planQueryParameters.getAll("field"), ["query"])
    assert.equal(await cdp.evaluate(`new URL(location.href).searchParams.get("at")`), String(AT))
    await cdp.evaluate(`history.back()`)
    await cdp.waitFor(`new URL(location.href).searchParams.get("view") === "pg.plans"`, "browser back to Plans")

    await cdp.evaluate(`([...document.querySelectorAll('.section-bar__tabs button')].find((button) => button.textContent.includes('Activity'))).click()`)
    await cdp.waitFor(`document.querySelector('[data-testid="pg-activity-table"] .entity-row') !== null`, "Activity rows for related navigation")
    await cdp.evaluate(`document.querySelector('[data-testid="pg-activity-table"] .entity-row').click()`)
    await cdp.waitFor(`document.querySelector('[data-testid="pg-activity-related-statements"]')?.disabled === false`, "Activity related Statements action")
    await cdp.evaluate(`document.querySelector('[data-testid="pg-activity-related-statements"]').click()`)
    await cdp.waitFor(`new URL(location.href).searchParams.get("view") === "pg.statements" && new URL(location.href).searchParams.get("find") === "database:operators AND query_id:991"`, "Activity opens all matching Statements")
    await waitForRequests(() => requests.some(({ query }) => new URLSearchParams(query).get("search") === "database:operators AND query_id:991"))
    const activityQueryRequest = requests.find(({ query }) => new URLSearchParams(query).get("search") === "database:operators AND query_id:991")
    assert.notEqual(activityQueryRequest, undefined)
    assert.equal(new URLSearchParams(activityQueryRequest.query).has("where.userid"), false)
    assert.equal(new URLSearchParams(activityQueryRequest.query).has("where.toplevel"), false)
    await cdp.evaluate(`history.back()`)
    await cdp.waitFor(`new URL(location.href).searchParams.get("view") === "pg.activity" && document.querySelector('[data-testid="pg-activity-table"]') !== null`, "Back restores Activity")

    await cdp.evaluate(`document.querySelector('[data-testid="process-tab"]').click()`)
    await cdp.waitFor(`new URL(location.href).searchParams.get("view") === null && document.querySelector('[data-testid="hour-timeline"]') !== null`, "Processes timeline")
    await cdp.waitFor(`[...document.querySelectorAll('[data-testid="timeline-preview-metric-select"] option')].some((option) => option.value === "disk_busy")`, "the recorded Process disk lane")
    await cdp.evaluate(`(() => { const picker = document.querySelector('[data-testid="timeline-preview-metric-select"]'); picker.value = "disk_busy"; picker.dispatchEvent(new Event("change", { bubbles: true })) })()`)
    await assertCompactTimelineContained(cdp, ".workspace .ga-act", "Processes")

    const hostClick = await cdp.evaluate(`(() => {
      const button = [...document.querySelectorAll(".source-tabs button")].find((candidate) => candidate.textContent === "Host")
      button.click()
      return button.textContent
    })()`)
    assert.equal(hostClick, "Host")
    await cdp.evaluate(`(() => {
      history.pushState({}, "", "/?at=${AT}&view=host.overview")
      dispatchEvent(new PopStateEvent("popstate"))
    })()`)
    await cdp.waitFor(`document.querySelector('[data-testid="use-table"]') !== null && document.querySelector(".system-main") !== null`, "the System Overview")
    await assertCompactTimelineContained(cdp, ".system-main", "Host")
    await cdp.send("Emulation.setDeviceMetricsOverride", { deviceScaleFactor: 1, height: 768, mobile: false, width: 1366 })
    await delay(600)
    const system = await cdp.evaluate(`(() => ({
      chart: document.querySelector('[data-testid^="system-group-chart-"]') !== null,
      metric: new URL(location.href).searchParams.get("metric"),
      source: document.querySelector(".source-active")?.textContent ?? null,
    }))()`)
    assert.equal(system.source, "Host")
    // The ledger opens quiet: no auto-selected metric, no force-opened chart.
    assert.equal(system.chart, false, JSON.stringify(system))
    assert.equal(system.metric, null, JSON.stringify(system))
    await cdp.waitFor(`document.querySelector('[data-testid="use-table"]') !== null`, "the System resource table")
    await cdp.waitFor(`document.querySelector('[data-testid="use-toggle-disk"]') !== null`, "the disk ledger row", 15_000)
    await cdp.evaluate(`(() => { const toggle = document.querySelector('[data-testid="use-toggle-disk"]'); if (toggle && toggle.getAttribute("aria-expanded") !== "true") toggle.click() })()`)
    await cdp.waitFor(`document.querySelector('[data-testid="use-expansion-disk"]') !== null`, "the expanded Disk row")
    assert.equal(await cdp.evaluate(`document.querySelector('[data-testid="use-toggle-disk"]')?.getAttribute("aria-expanded")`), "true")
    await cdp.waitFor(`document.querySelector('[data-testid="use-toggle-cpu"]') !== null`, "the cpu ledger row", 15_000)
    await cdp.evaluate(`(() => { const toggle = document.querySelector('[data-testid="use-toggle-cpu"]'); if (toggle && toggle.getAttribute("aria-expanded") !== "true") toggle.click() })()`)
    await cdp.waitFor(`document.querySelector('[data-testid="system-metric-cpu_used_cores"]') !== null`, "the CPU cards", 15_000)
    await cdp.evaluate(`document.querySelector('[data-testid="system-metric-cpu_used_cores"]').click()`)
    await cdp.waitFor(`document.querySelector('[data-testid="system-group-chart-cpu"] .uplot-host canvas') !== null`, "the inline CPU chart")
    await assertHoverGeometryStable(cdp, '[data-testid="system-cpu-composition"]', "wide System dock")
    await cdp.send("Emulation.setDeviceMetricsOverride", { deviceScaleFactor: 1, height: 900, mobile: false, width: 420 })
    await settleLayout(cdp)
    await assertHoverGeometryStable(cdp, '[data-testid="system-cpu-composition"]', "420px System dock")
    await cdp.send("Emulation.setDeviceMetricsOverride", { deviceScaleFactor: 1, height: 667, mobile: true, width: 375 })
    await settleLayout(cdp)
    const ledger = await cdp.evaluate(`(() => {
      const cells = [...document.querySelectorAll('.use-cell')].flatMap((cell) => {
        const label = cell.querySelector('.use-cell-qualifier')
        const value = cell.querySelector('.use-cell-value')
        if (label === null || value === null) return []
        return [{
          clipped: label.scrollWidth > label.clientWidth || value.scrollWidth > value.clientWidth,
          label: label.textContent,
          value: value.textContent,
        }]
      })
      const network = [...document.querySelectorAll('[data-testid="use-row-network"] .use-cell-qualifier')]
        .map((label) => label.textContent).join(" · ")
      return { cells, network, sideways: document.documentElement.scrollWidth > document.documentElement.clientWidth }
    })()`)
    // A cell that prints two readings names both in its single action.
    assert.equal(ledger.network, "RX · TX", JSON.stringify(ledger))
    assert.deepEqual(ledger.cells.filter((cell) => cell.clipped), [], `phone ledger clips: ${JSON.stringify(ledger.cells)}`)
    assert.equal(ledger.sideways, false, JSON.stringify(ledger))
    for (const [width, height] of [[1920, 1080], [1366, 768], [1280, 431], [1024, 768], [1024, 1366]]) {
      await cdp.send("Emulation.setDeviceMetricsOverride", { deviceScaleFactor: 1, height, mobile: false, width })
      const layout = await cdp.evaluate(`document.fonts.ready.then(() => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => { try {
        window.scrollTo(0, 0)
        const bounds = (node) => {
          const rect = node.getBoundingClientRect()
          return { bottom: rect.bottom, height: rect.height, left: rect.left, right: rect.right, top: rect.top, width: rect.width }
        }
        const consolePanel = document.querySelector(".system-main")
        const main = document.querySelector(".system-main")
        const history = document.querySelector('[data-testid="system-group-chart-cpu"]')
        const expansion = document.querySelector('[data-testid="use-expansion-cpu"]')
        const chart = history.querySelector(".uplot-figure")
        const canvas = chart.querySelector("canvas")
        const host = chart.querySelector(".uplot-host")
        const plot = chart.querySelector(".u-over")
        const contentBottom = document.querySelector('[data-testid="use-table"]').getBoundingClientRect().bottom
        const panels = [document.querySelector(".timeline-shell"), history]
        const overlaps = []
        for (let left = 0; left < panels.length; left += 1) {
          for (let right = left + 1; right < panels.length; right += 1) {
            const a = panels[left].getBoundingClientRect()
            const b = panels[right].getBoundingClientRect()
            if (Math.min(a.right, b.right) - Math.max(a.left, b.left) > 1
              && Math.min(a.bottom, b.bottom) - Math.max(a.top, b.top) > 1) {
              overlaps.push([panels[left].className, panels[right].className])
            }
          }
        }
        const historyBounds = bounds(history)
        const chartBounds = bounds(chart)
        resolve({
          chart: chartBounds,
          chartAccess: {
            canvasAriaHidden: canvas.getAttribute("aria-hidden"),
            canvasCount: chart.querySelectorAll(".uplot-host canvas").length,
            hostLabel: host.getAttribute("aria-label"),
            hostRole: host.getAttribute("role"),
            navigator: chart.querySelector('input.chart-navigator[type="range"]') !== null,
            summary: chart.querySelector(".chart-summary")?.textContent ?? "",
          },
          console: bounds(consolePanel),
          contentBottom,
          documentClientWidth: document.documentElement.clientWidth,
          documentScrollWidth: document.documentElement.scrollWidth,
          expansion: bounds(expansion),
          history: historyBounds,
          historyTail: historyBounds.bottom - chartBounds.bottom,
          host: bounds(host),
          main: bounds(main),
          overlaps,
          plot: bounds(plot),
        })
      } catch (error) { resolve({ error: String(error && error.stack || error) }) } }))))`)
      assert.equal(layout.error, undefined, layout.error)
      assert.ok(layout.chart.height >= 300 && layout.chart.height <= 360, `${width}x${height} System chart height: ${JSON.stringify(layout)}`)
      assert.ok(layout.host.height >= 190, `${width}x${height} System chart host height: ${JSON.stringify(layout)}`)
      assert.ok(layout.plot.height >= 145, `${width}x${height} System plot height: ${JSON.stringify(layout)}`)
      assert.ok(layout.history.left >= layout.expansion.left - 1 && layout.history.right <= layout.expansion.right + 1
        && layout.history.top >= layout.expansion.top - 1 && layout.history.bottom <= layout.expansion.bottom + 1,
      `${width}x${height} System expansion containment: ${JSON.stringify(layout)}`)
      assert.deepEqual(layout.chartAccess.canvasAriaHidden, "true")
      assert.equal(layout.chartAccess.canvasCount, 1)
      assert.equal(layout.chartAccess.hostRole, "img")
      assert.match(layout.chartAccess.hostLabel, /CPU used.*cores/)
      assert.equal(layout.chartAccess.navigator, true)
      assert.ok(layout.chartAccess.summary.length > 0)
      assert.ok(layout.history.height - layout.chart.height <= 240 && layout.historyTail >= -1 && layout.historyTail <= 30, `${width}x${height} compact System dock: ${JSON.stringify(layout)}`)
      assert.ok(Math.abs(layout.console.bottom - layout.contentBottom) <= 1.5, `${width}x${height} content-sized System layout: ${JSON.stringify(layout)}`)
      assert.ok(layout.chart.left >= layout.history.left - 1 && layout.chart.right <= layout.history.right + 1
        && layout.chart.top >= layout.history.top - 1 && layout.chart.bottom <= layout.history.bottom + 1,
      `${width}x${height} System chart containment: ${JSON.stringify(layout)}`)
      assert.ok(layout.documentScrollWidth <= layout.documentClientWidth, `${width}x${height} System document overflow: ${JSON.stringify(layout)}`)
      assert.deepEqual(layout.overlaps, [], `${width}x${height} System panel overlaps`)
    }
    await cdp.send("Emulation.setDeviceMetricsOverride", { deviceScaleFactor: 1, height: 1080, mobile: false, width: 1920 })
    await cdp.waitFor(`document.querySelector('[data-testid="use-table"]') !== null`, "the overview resource table")
    const overviewOrder = await cdp.evaluate(`(() => {
      const table = document.querySelector('[data-testid="use-table"]').getBoundingClientRect()
      const inspector = document.querySelector('[data-testid="inspector"]')?.getBoundingClientRect() ?? null
      return { gap: inspector === null ? null : inspector.left - table.right }
    })()`)
    assert.equal(overviewOrder.gap, null, `overview navigation closes the prior Inspector: ${JSON.stringify(overviewOrder)}`)
    await cdp.waitFor(`document.querySelector('[data-testid="use-toggle-cpu"]') !== null`, "the cpu ledger row", 15_000)
    await cdp.evaluate(`(() => { const toggle = document.querySelector('[data-testid="use-toggle-cpu"]'); if (toggle && toggle.getAttribute("aria-expanded") !== "true") toggle.click() })()`)
    await cdp.waitFor(`document.querySelector('[data-testid="system-metric-cpu_used_cores"]') !== null`, "CPU metrics after Overview")
    await cdp.evaluate(`document.querySelector('[data-testid="system-metric-cpu_used_cores"]').click()`)
    await cdp.waitFor(`document.querySelector('[data-testid="system-group-chart-cpu"] .uplot-host canvas') !== null`, "the inline CPU chart after Overview")
    await cdp.evaluate(`(() => {
      if (window.__kronikaAxisText !== undefined) return
      window.__kronikaAxisText = []
      const original = CanvasRenderingContext2D.prototype.fillText
      CanvasRenderingContext2D.prototype.fillText = function (value, ...args) {
        window.__kronikaAxisText.push(String(value))
        return original.call(this, value, ...args)
      }
    })()`)
    const chartThemes = []
    for (let themeIndex = 0; themeIndex < 2; themeIndex += 1) {
      const theme = await cdp.evaluate(`document.documentElement.dataset.theme`)
      chartThemes.push(theme)
      for (const [width, height] of [[1920, 1080], [1366, 768], [1280, 431], [1024, 768], [390, 844]]) {
        await cdp.send("Emulation.setDeviceMetricsOverride", { deviceScaleFactor: 1, height, mobile: false, width })
        const state = await cdp.evaluate(`document.fonts.ready.then(() => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => { try {
          const figure = document.querySelector('[data-testid="system-group-chart-cpu"] .uplot-figure')
          const host = figure.querySelector(".uplot-host")
          const canvas = host.querySelector("canvas")
          const plot = host.querySelector(".u-over")
          const bounds = (node) => { const rect = node.getBoundingClientRect(); return { bottom: rect.bottom, height: rect.height, left: rect.left, right: rect.right, top: rect.top, width: rect.width } }
          resolve({
            backingRatio: canvas.width / canvas.getBoundingClientRect().width,
            canvas: bounds(canvas),
            canvasAriaHidden: canvas.getAttribute("aria-hidden"),
            clientWidth: document.documentElement.clientWidth,
            figure: bounds(figure),
            host: bounds(host),
            hostLabel: host.getAttribute("aria-label"),
            hostRole: host.getAttribute("role"),
            navigatorCount: figure.querySelectorAll('input.chart-navigator[type="range"]').length,
            plot: bounds(plot),
            scrollWidth: document.documentElement.scrollWidth,
            summary: figure.querySelector(".chart-summary")?.textContent ?? "",
          })
        } catch (error) { resolve({ error: String(error && error.stack || error) }) } }))))`)
        assert.equal(state.error, undefined, state.error)
        assert.equal(state.canvasAriaHidden, "true", `${theme} ${width}px canvas accessibility: ${JSON.stringify(state)}`)
        assert.equal(state.hostRole, "img", `${theme} ${width}px chart role: ${JSON.stringify(state)}`)
        assert.match(state.hostLabel, /CPU used.*cores/, `${theme} ${width}px chart unit: ${JSON.stringify(state)}`)
        assert.equal(state.navigatorCount, 1, `${theme} ${width}px sample navigator: ${JSON.stringify(state)}`)
        assert.ok(state.summary.length > 0, `${theme} ${width}px chart summary: ${JSON.stringify(state)}`)
        assert.ok(state.plot.width >= 120, `${theme} ${width}px plot width: ${JSON.stringify(state)}`)
        assert.ok(state.host.height >= 150, `${theme} ${width}px chart host height: ${JSON.stringify(state)}`)
        assert.ok(state.plot.height >= 80, `${theme} ${width}px plot height: ${JSON.stringify(state)}`)
        assert.ok(state.canvas.left >= state.host.left - 1 && state.canvas.right <= state.host.right + 1,
          `${theme} ${width}px canvas bounds: ${JSON.stringify(state)}`)
        assert.ok(state.figure.left >= -1 && state.figure.right <= state.clientWidth + 1,
          `${theme} ${width}px chart viewport: ${JSON.stringify(state)}`)
        assert.ok(state.scrollWidth <= state.clientWidth, `${theme} ${width}px page overflow: ${JSON.stringify(state)}`)
        assert.ok(state.backingRatio >= 0.95 && state.backingRatio <= 1.05,
          `${theme} ${width}px DPR 1 backing store: ${JSON.stringify(state)}`)
      }
      if (themeIndex === 0) {
        await cdp.evaluate(`document.querySelector('[aria-label="Theme"]').click()`)
        await cdp.waitFor(`document.documentElement.dataset.theme !== ${JSON.stringify(theme)}`, "the second chart theme")
      }
    }
    assert.deepEqual(new Set(chartThemes), new Set(["dark", "light"]))
    const axisText = await cdp.evaluate(`window.__kronikaAxisText`)
    assert.equal(axisText.some((text) => text.includes("Time, browser local")), false, JSON.stringify(axisText))
    const timeAxes = axisText.filter((text) => /^\d{2}:\d{2}$/.test(text))
    assert.equal(timeAxes.length > 0, true, JSON.stringify(axisText))
    assert.equal(axisText.some((text) => /GMT|UTC|\.\d{3}(?!\d)/.test(text)), false, JSON.stringify(axisText))
    assert.equal(axisText.some((text) => text.includes("%")), true, JSON.stringify(axisText))
    assert.equal(axisText.some((text) => /^0%?$/.test(text)), true, JSON.stringify(axisText))
    assert.equal(axisText.some((text) => /^100%?$/.test(text)), true, JSON.stringify(axisText))

    await cdp.send("Emulation.setDeviceMetricsOverride", { deviceScaleFactor: 2, height: 768, mobile: false, width: 1366 })
    await cdp.evaluate(`document.querySelector('[aria-label="Theme"]').click()`)
    await cdp.waitFor(`(() => {
      const canvas = document.querySelector('[data-testid="system-group-chart-cpu"] .uplot-host canvas')
      return canvas !== null && canvas.width / canvas.getBoundingClientRect().width >= 1.9
    })()`, "the DPR 2 chart backing store")
    const dprTwo = await cdp.evaluate(`(() => {
      const canvas = document.querySelector('[data-testid="system-group-chart-cpu"] .uplot-host canvas')
      return { ratio: canvas.width / canvas.getBoundingClientRect().width, screen: devicePixelRatio }
    })()`)
    assert.ok(dprTwo.ratio >= 1.9 && dprTwo.ratio <= 2.1, JSON.stringify(dprTwo))
    assert.equal(dprTwo.screen, 2)
    await cdp.send("Emulation.setDeviceMetricsOverride", { deviceScaleFactor: 1, height: 768, mobile: false, width: 1024 })
    await cdp.evaluate(`document.querySelector('[aria-label="Theme"]').click()`)
    await cdp.waitFor(`(() => {
      const canvas = document.querySelector('[data-testid="system-group-chart-cpu"] .uplot-host canvas')
      const ratio = canvas?.width / canvas?.getBoundingClientRect().width
      return ratio >= 0.95 && ratio <= 1.05
    })()`, "the restored DPR 1 chart backing store")

    const chartRequestsBeforeInspectorClose = requests.filter(({ path }) => path.startsWith("/api/")).length
    assert.equal(await cdp.evaluate(`document.querySelector('[data-testid="system-group-chart-cpu"] .chart-expand, [data-testid="system-group-chart-cpu"] [role="dialog"].uplot-expanded') === null`), true)
    await delay(120)
    assert.equal(requests.filter(({ path }) => path.startsWith("/api/")).length, chartRequestsBeforeInspectorClose)

    await cdp.evaluate(`document.querySelector('[data-testid="use-toggle-cpu"]').click()`)
    await cdp.waitFor(`document.querySelector('[data-testid="use-expansion-cpu"]') === null`, "the collapsed CPU row")
    assert.equal(await cdp.evaluate(`document.querySelector('[data-testid="system-metric-cpu_used_cores"]') === null`), true)

    await cdp.send("Emulation.setDeviceMetricsOverride", { deviceScaleFactor: 1, height: 768, mobile: false, width: 1366 })
    assert.equal(await cdp.evaluate(`document.querySelector('[data-testid="hour-timeline"] input.chart-navigator').dataset.recordedTimestamp`), String(AT))
    const sampleText = await cdp.evaluate(`document.querySelector('[data-testid="hour-timeline"] input.chart-navigator').getAttribute("aria-valuetext")`)
    assert.match(sampleText, /^01:30:00;/)
    assert.doesNotMatch(sampleText, /GMT|UTC|\.000/)
    assert.match(sampleText, /82/)

    const arrow = async (key, expected) => {
      await cdp.evaluate(`window.dispatchEvent(new KeyboardEvent("keydown", { bubbles: true, cancelable: true, key: ${JSON.stringify(key)} }))`)
      await cdp.waitFor(`new URL(location.href).searchParams.get("at") === "${expected}"`, `${key} to ${expected}`)
      await cdp.waitFor(`document.querySelector('[data-testid="hour-timeline"] input.chart-navigator').dataset.recordedTimestamp === "${expected}"`, `${key} recorded sample ${expected}`)
    }
    await arrow("ArrowLeft", BEFORE_AT)
    await arrow("ArrowRight", AT)
    await arrow("ArrowRight", AFTER_AT)
    assert.equal(await cdp.evaluate(`document.querySelectorAll('[data-testid="hour-timeline"] .uplot').length`), 1)

    await cdp.evaluate(`document.querySelector('[data-testid="locale-ru"]').click()`)
    await switchZone(cdp, "utc")
    await cdp.waitFor(`document.documentElement.lang === "ru" && ${ZONE_VALUE} === "utc" && ${ZONE_LABEL} === "UTC" && document.querySelector('[data-testid="hour-timeline"] input.chart-navigator').getAttribute("aria-valuetext")?.startsWith("05:30:07;")`, "the chart UTC render")
    const utcSample = await cdp.evaluate(`document.querySelector('[data-testid="hour-timeline"] input.chart-navigator').getAttribute("aria-valuetext")`)
    assert.match(utcSample, /^05:30:07;/)
    assert.doesNotMatch(utcSample, /GMT|UTC|\.\d{3}(?!\d)/)
    await cdp.evaluate(`document.querySelector('[data-testid="locale-en"]').click()`)
    await switchZone(cdp, "browser")
    await cdp.waitFor(`document.documentElement.lang === "en" && ${ZONE_VALUE} === "browser" && ${ZONE_LABEL} === "Local" && document.querySelector('[data-testid="hour-timeline"] input.chart-navigator').getAttribute("aria-valuetext")?.startsWith("01:30:07;")`, "the chart local-time restore")

    const navigateTo = async (timestamp) => {
      const target = await cdp.evaluate(`(() => {
        const url = new URL(location.href)
        url.searchParams.set("at", "${timestamp}")
        return url.href
      })()`)
      await cdp.send("Page.navigate", { url: target })
      await cdp.waitFor(`document.querySelector('[data-testid="hour-timeline"] input.chart-navigator') !== null`, `timeline at ${timestamp}`, 15_000)
    }
    await navigateTo(DST_EDT_HOUR + 1_800_000_000)
    await cdp.waitFor(`document.querySelector('[data-testid="hour-timeline"] input.chart-navigator').dataset.recordedTimestamp === "${DST_EDT_HOUR + 1_800_000_000}"`, "the repeated first recorded sample")
    assert.equal(await cdp.evaluate(`new URL(location.href).searchParams.get("at")`), String(DST_EDT_HOUR + 1_800_000_000))
    const dstEdt = await cdp.evaluate(`document.querySelector('[data-testid="hour-timeline"] input.chart-navigator').getAttribute("aria-valuetext")`)
    assert.match(dstEdt, /^01:30:00;/)
    assert.doesNotMatch(dstEdt, /GMT|UTC|\.000/)
    await navigateTo(DST_EST_HOUR + 1_800_000_000)
    await cdp.waitFor(`document.querySelector('[data-testid="hour-timeline"] input.chart-navigator').dataset.recordedTimestamp === "${DST_EST_HOUR + 1_800_000_000}"`, "the repeated second recorded sample")
    assert.equal(await cdp.evaluate(`new URL(location.href).searchParams.get("at")`), String(DST_EST_HOUR + 1_800_000_000))
    const dstEst = await cdp.evaluate(`document.querySelector('[data-testid="hour-timeline"] input.chart-navigator').getAttribute("aria-valuetext")`)
    assert.match(dstEst, /^01:30:00;/)
    assert.doesNotMatch(dstEst, /GMT|UTC|\.000/)
    assert.equal(dstEdt.split(";")[0], dstEst.split(";")[0])
    assert.deepEqual(errors, [])
    assert.deepEqual(external, [])
  } finally {
    socket?.close()
    await stopBrowser(browser)
    await new Promise((resolve) => server.close(resolve))
    await removeBrowserProfile(profile)
  }
})
