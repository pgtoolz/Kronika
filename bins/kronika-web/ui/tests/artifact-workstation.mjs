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
  browserDebugPort,
  browserIsAuthenticated,
  cdpSession,
  enablePage,
  HOUR,
  launchBrowser,
  ndjson,
  pageSocket,
  removeBrowserProfile,
  SEGMENT,
  SESSION_COOKIE,
  stopBrowser,
  trackPage,
  unauthorized,
} from "./artifact-browser.mjs"
import { previewHeight, settleLayout, sparsePostgresGeometry, sparsePostgresSeamGeometry } from "./artifact-geometry.mjs"
import {
  answerHeatmap,
  answerSnapshotNeighbor,
  progressVacuumRecords,
  snapshotRecords,
  statementRecords,
  timelineRecords,
  vacuumHourRecords,
} from "./artifact-records.mjs"
import { activityFixtureSeed, processSummaryRecords, viewportActivityRow } from "./artifact-system-records.mjs"

test("forensic workstation keeps exact preview and one responsive Inspector", { timeout: 90_000 }, async () => {
  const html = gunzipSync(await readFile(ARTIFACT))
  const authState = { valid: true }
  const [activityLayout, activityTemplate] = activityFixtureSeed()
  const forensicSnapshots = [
    ...snapshotRecords().filter((record) => (record.record === "layout" ? record.layout.type_id : record.type_id) !== "1001004"),
    activityLayout,
    ...Array.from({ length: 12 }, (_, index) => viewportActivityRow(activityTemplate, 3_000 + index, AT, index)),
    ...progressVacuumRecords(),
    ...statementRecords(false),
  ]
  const forensicTimeline = [
    ...timelineRecords(HOUR, true).map((record) => record.record !== "finished_segment" ? record : {
      ...record,
      sections: [...record.sections, {
        logical_name: "pg_stat_progress_vacuum", physical_name: "pg_stat_progress_vacuum", type_id: "1012006",
        implementation: "postgresql", source_family: "postgresql", rows: "1", bytes: "256",
      }],
    }),
    { record: "lane_context", segment_id: SEGMENT, postgresql_interval_seconds: null, environment: 0 },
    { record: "lane", segment_id: SEGMENT, lane: "cpu_busy", ts: String(AT), value: 54 },
    { record: "lane", segment_id: SEGMENT, lane: "pg_running", ts: String(AT), value: 3 },
    { record: "lane", segment_id: SEGMENT, lane: "pg_waiting", ts: String(AT), value: 1 },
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
    if (url.pathname === "/api/instance-label") {
      response.writeHead(200, { "Content-Type": "application/json" })
      response.end(JSON.stringify({ record: "instance_label", database: "artifact_db" }))
      return
    }
    if (url.pathname === "/api/snapshot/neighbor") return answerSnapshotNeighbor(url, response)
    if (url.pathname === "/api/heatmap") return answerHeatmap(url, response)
    if (url.pathname === "/api/catalog") return ndjson(response, [])
    if (url.pathname === "/api/hour") {
      const section = url.searchParams.get("section")
      if (section === "os_process_summary") return ndjson(response, processSummaryRecords(HOUR, 3, 80))
      if (section === "os_process") return ndjson(response, forensicSnapshots)
      if (section === "pg_stat_progress_vacuum") return ndjson(response, vacuumHourRecords(url))
      return ndjson(response, section === null ? [...forensicTimeline, {
        record: "finding", logical_name: "pg_log_errors", kind: "event", type_id: "1009001",
        field_ordinal: 1, row_ordinal: "1", ts: String(AFTER_AT),
      }] : [])
    }
    if (url.pathname === `/api/segments/${SEGMENT}/snapshot`) return ndjson(response, forensicSnapshots)
    response.writeHead(404)
    response.end()
  })
  await new Promise((resolve, reject) => {
    server.once("error", reject)
    server.listen(0, "127.0.0.1", resolve)
  })
  const address = server.address()
  if (address === null || typeof address === "string") throw new Error("forensic workstation server has no TCP address")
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
    await cdp.send("Network.setCookie", { name: "kronika_session", url: origin, value: SESSION_COOKIE.slice(SESSION_COOKIE.indexOf("=") + 1) })
    const viewports = [
      { height: 800, kind: "desktop", mobile: false, width: 1280 },
      { height: 900, kind: "tablet", mobile: false, width: 800 },
      { height: 800, kind: "phone", mobile: true, width: 360 },
    ]
    for (const viewport of viewports) {
      await cdp.send("Emulation.setDeviceMetricsOverride", { deviceScaleFactor: 1, height: viewport.height, mobile: viewport.mobile, width: viewport.width })
      await cdp.send("Page.navigate", { url: `${origin}/?at=${AT}&lens=cpu` })
      await cdp.waitFor(`document.querySelector('.process-summary-inline > div:first-child strong')?.textContent === "1.5"`, `${viewport.kind} process summary`, 15_000)
      await cdp.waitFor(`document.querySelectorAll('[data-testid="process-table"] .entity-row').length > 10 && (${viewport.width > 520 ? `document.querySelector('[data-testid="hour-timeline"] canvas') !== null` : "true"})`, `${viewport.kind} workstation`).catch(async error => { throw new Error(`${error.message}: ${JSON.stringify(await cdp.evaluate(`({ canvas: document.querySelector('[data-testid="hour-timeline"] canvas') !== null, rows: document.querySelectorAll('[data-testid="process-table"] .entity-row').length, timeline: document.querySelector('[data-testid^="timeline-"]')?.dataset.testid, errors: ${JSON.stringify(page.errors)}, url: location.href })`))}`) })
      await settleLayout(cdp)
      const closed = await cdp.evaluate(`(() => {
        const bounds = (node) => { const rect = node.getBoundingClientRect(); return { bottom: rect.bottom, height: rect.height, left: rect.left, right: rect.right, top: rect.top, width: rect.width } }
        const topbar = document.querySelector('.topbar')
        const top = bounds(topbar)
        const painted = [...topbar.children].filter((node) => getComputedStyle(node).display !== 'none').map(bounds)
        const scroll = document.querySelector('[data-testid="process-table"] .entity-scroll')
        const scrollRect = scroll.getBoundingClientRect()
        const visibleRows = [...document.querySelectorAll('[data-testid="process-table"] .entity-row')].filter((row) => {
          const rect = row.getBoundingClientRect()
          return rect.bottom > scrollRect.top && rect.top < scrollRect.bottom
        }).length
        return {
          clocks: [...document.querySelectorAll('[data-testid="cursor-time"], [data-testid="cursor-row-time"], .snapshot-time')].filter((node) => {
            const rect = node.getBoundingClientRect()
            return getComputedStyle(node).display !== 'none' && rect.width > 0 && rect.height > 0
          }).map((node) => node.textContent.trim()),
          documentOverflow: document.documentElement.scrollWidth > document.documentElement.clientWidth,
          inspector: document.querySelector('[data-testid="inspector"]') !== null,
          painted,
          paintedInside: painted.every((rect) => rect.left >= top.left - 2 && rect.right <= top.right + 2 && rect.top >= top.top - 2 && rect.bottom <= top.bottom + 2),
          preview: bounds(document.querySelector('.workspace > .timeline-preview')),
          scroll: bounds(scroll),
          top,
          visibleRows,
        }
      })()`)
      assert.equal(closed.inspector, false, viewport.kind)
      assert.equal(closed.clocks.length, 1, `${viewport.kind} owns one cursor clock: ${JSON.stringify(closed.clocks)}`)
      assert.match(closed.clocks[0], /^\d{2}:\d{2}:\d{2}$/)
      assert.equal(closed.documentOverflow, false, `${viewport.kind}: ${JSON.stringify(closed)}`)
      assert.equal(closed.paintedInside, true, `${viewport.kind}: ${JSON.stringify(closed)}`)
      assert.ok(Math.abs(closed.preview.height - previewHeight(viewport.width)) <= .5, `${viewport.kind}: ${JSON.stringify(closed)}`)
      for (const locale of ["ru", "en"]) {
        await cdp.evaluate(`document.querySelector('[data-testid="locale-${locale}"]').click()`)
        await cdp.waitFor(`document.documentElement.lang === "${locale}"`, `${viewport.kind} ${locale} clock`)
        assert.equal(await cdp.evaluate(`[...document.querySelectorAll('[data-testid="cursor-time"], [data-testid="cursor-row-time"], .snapshot-time')].filter((node) => { const rect = node.getBoundingClientRect(); return getComputedStyle(node).display !== 'none' && rect.width > 0 && rect.height > 0 }).length`), 1, `${viewport.kind} ${locale} charts-off clock`)
      }

      const cursorRow = await cdp.evaluate(`(() => {
        const row = document.querySelector('[data-testid="cursor-row"]')
        if (row === null || getComputedStyle(row).display === 'none') return { shown: false }
        const reading = row.querySelector('[data-testid="cursor-row-reading"]')
        const buttons = [...row.querySelectorAll('button')].map((button) => {
          const box = button.getBoundingClientRect()
          return { disabled: button.disabled, height: box.height, label: button.getAttribute('aria-label'), width: box.width }
        })
        const fits = (node) => node.scrollWidth <= node.clientWidth
        return {
          buttons,
          height: row.getBoundingClientRect().height,
          readingFits: fits(reading), readingText: reading.textContent,
          shown: true,
        }
      })()`)
      if (viewport.width > 520) {
        assert.equal(cursorRow.shown, false, `${viewport.kind} has the plot and the arrow keys: ${JSON.stringify(cursorRow)}`)
      } else {
        assert.equal(cursorRow.shown, true, `${viewport.kind}: ${JSON.stringify(cursorRow)}`)
        assert.equal(cursorRow.buttons.length, 2, JSON.stringify(cursorRow))
        assert.equal(cursorRow.height, 66, JSON.stringify(cursorRow))
        assert.ok(cursorRow.buttons.every((button) => button.height >= 44 && button.width >= 44), `${viewport.kind} cursor steps stay tappable: ${JSON.stringify(cursorRow)}`)
        assert.equal(cursorRow.readingFits, true, `${viewport.kind} lane reading must not clip: ${JSON.stringify(cursorRow)}`)
        assert.equal(await cdp.evaluate(`document.querySelector('[data-testid="cursor-row-time"]')`), null)
        assert.equal(await cdp.evaluate(`document.querySelector('.workspace > .timeline-preview [data-testid="timeline-preview-reading"]') === null || getComputedStyle(document.querySelector('.workspace > .timeline-preview [data-testid="timeline-preview-reading"]')).display === 'none'`), true, `${viewport.kind} keeps one reading, not a clipped copy`)
        const before = await cdp.evaluate(`new URL(location.href).searchParams.get('at')`)
        await cdp.evaluate(`document.querySelector('[data-testid="cursor-row"] button:first-of-type').click()`)
        await cdp.waitFor(`new URL(location.href).searchParams.get('at') !== ${JSON.stringify(before)}`, `${viewport.kind} cursor stepped back`)
        const stepped = await cdp.evaluate(`new URL(location.href).searchParams.get('at')`)
        assert.ok(Number(stepped) < Number(before), `${viewport.kind} stepped to ${stepped} from ${before}`)
        await cdp.evaluate(`document.querySelector('[data-testid="cursor-row"] button:last-of-type').click()`)
        await cdp.waitFor(`new URL(location.href).searchParams.get('at') === ${JSON.stringify(before)}`, `${viewport.kind} cursor stepped forward`)

        // The health split is the reading both roles route on, and the widest
        // one the formatter can produce. RU spaces its percent sign, so its
        // saturated form is the worst case at any width.
        await cdp.evaluate(`(() => {
          const select = document.querySelector('.workspace > .timeline-preview [data-testid="timeline-preview-metric-select"]')
          select.value = 'health'
          select.dispatchEvent(new Event('change', { bubbles: true }))
        })()`)
        await cdp.waitFor(`document.querySelector('[data-testid="cursor-row-reading"]')?.textContent.includes('Overall')`, `${viewport.kind} health split`)
        await settleLayout(cdp)
        const health = await cdp.evaluate(`(() => {
          const reading = document.querySelector('[data-testid="cursor-row-reading"]')
          const style = getComputedStyle(reading)
          const context = document.createElement('canvas').getContext('2d')
          context.font = style.fontWeight + ' ' + style.fontSize + ' ' + style.fontFamily
          return {
            clipped: reading.scrollWidth > reading.clientWidth,
            room: reading.clientWidth,
            saturated: context.measureText('Overall 100 % · OS 100 % · PostgreSQL 100 %').width,
            text: reading.textContent,
          }
        })()`)
        // Wrapped, the four summary facts cost four lines; scrolled, they cost
        // one and every fact is still reachable.
        const summary = await cdp.evaluate(`(() => {
          const summary = document.querySelector('.process-summary-inline')
          const stamp = document.querySelector('.section-bar > .snapshot-time')
          const facts = [...summary.children]
          return {
            duplicateStamp: stamp !== null && getComputedStyle(stamp).display !== 'none',
            facts: facts.length,
            head: document.querySelector('[data-testid="process-table"] .entity-head').getBoundingClientRect().top,
            height: summary.getBoundingClientRect().height,
            sectionBar: document.querySelector('.section-bar').getBoundingClientRect().height,
            reachable: summary.scrollWidth <= summary.clientWidth || summary.scrollWidth <= summary.clientWidth + summary.scrollLeftMax || getComputedStyle(summary).overflowX === 'auto',
          }
        })()`)
        assert.ok(summary.facts >= 4, `${viewport.kind} keeps every summary fact: ${JSON.stringify(summary)}`)
        assert.ok(summary.height <= 32, `${viewport.kind} summary must stay one row: ${JSON.stringify(summary)}`)
        assert.equal(summary.reachable, true, `${viewport.kind} summary must scroll, not clip: ${JSON.stringify(summary)}`)
        assert.equal(summary.duplicateStamp, false, `${viewport.kind} prints the cursor instant once: ${JSON.stringify(summary)}`)
        assert.ok(summary.head <= viewport.height * .6, `${viewport.kind} table head sits at ${summary.head}`)

        assert.match(health.text, /Overall .* OS .* PostgreSQL/, JSON.stringify(health))
        assert.equal(health.clipped, false, `${viewport.kind} health split clips: ${JSON.stringify(health)}`)
        assert.ok(health.saturated <= health.room, `${viewport.kind} saturated health split needs ${health.saturated} of ${health.room}`)
      }

      await cdp.evaluate(`document.querySelector('[data-testid="process-table"] .entity-row').click()`)
      await cdp.waitFor(`document.querySelector('[data-testid="inspector"][data-panel="detail"]') !== null`, `${viewport.kind} Detail Inspector`)
      await settleLayout(cdp)
      const opened = await cdp.evaluate(`(() => {
        const bounds = (node) => { const rect = node.getBoundingClientRect(); return { bottom: rect.bottom, height: rect.height, left: rect.left, right: rect.right, top: rect.top, width: rect.width } }
        const inspector = bounds(document.querySelector('[data-testid="inspector"]'))
        const scroll = document.querySelector('[data-testid="process-table"] .entity-scroll')
        const scrollRect = scroll.getBoundingClientRect()
        const visibleRows = [...document.querySelectorAll('[data-testid="process-table"] .entity-row')].filter((row) => {
          const rect = row.getBoundingClientRect()
          return rect.bottom > scrollRect.top && rect.top < scrollRect.bottom
        }).length
        const query = new URL(location.href).searchParams
        return { body: bounds(document.querySelector('.inspector-body')), inspector, panel: query.get('panel'), row: query.get('row'), scroll: bounds(scroll), visibleRows }
      })()`)
      assert.notEqual(opened.row, null, viewport.kind)
      assert.equal(opened.panel, null, viewport.kind)
      if (viewport.kind === "desktop") {
        assert.ok(Math.abs(opened.inspector.width - closed.preview.width) <= 1, JSON.stringify(opened))
        assert.ok(opened.inspector.top >= opened.scroll.bottom - 1, JSON.stringify(opened))
        assert.ok(opened.scroll.height > 0 && opened.scroll.height < closed.scroll.height, JSON.stringify({ closed, opened }))
        assert.ok(opened.visibleRows > 0, JSON.stringify({ closed, opened }))
      } else if (viewport.kind === "tablet") {
        assert.ok(Math.abs(opened.inspector.width - 384) <= 1, JSON.stringify(opened))
        assert.ok(Math.abs(opened.scroll.width - closed.scroll.width) <= 1, JSON.stringify({ closed, opened }))
      } else {
        assert.ok(Math.abs(opened.inspector.width - viewport.width) <= 1, JSON.stringify(opened))
        assert.ok(opened.inspector.height <= 480.5, JSON.stringify(opened))
        assert.ok(opened.inspector.height >= 300 && opened.body.height >= 250, JSON.stringify(opened))
      }
      await cdp.evaluate(`([...document.querySelectorAll('.inspector-tabs button')].find((button) => button.textContent === 'Chart')).click()`)
      await cdp.waitFor(`new URL(location.href).searchParams.get('panel') === 'chart' && document.querySelector('[data-testid="inspector-chart"] .inspector-chart-slot [data-testid="process-history"]') !== null`, `${viewport.kind} entity Chart Inspector`)
      await settleLayout(cdp)
      assert.equal(await cdp.evaluate(`document.querySelector('[data-testid="inspector-chart"] [data-testid="timeline-metric-select"]') === null`), true, `${viewport.kind} entity chart replaces the shared timeline`)
      assert.ok(Math.abs(await cdp.evaluate(`document.querySelector('.workspace > .timeline-preview').getBoundingClientRect().height`) - previewHeight(viewport.width)) <= .5, `${viewport.kind} preview keeps its figure beside the entity chart`)
      await cdp.evaluate(`document.querySelector('.inspector-close').click()`)
      await cdp.waitFor(`document.querySelector('[data-testid="inspector"]') === null`, `${viewport.kind} Inspector closed`)
      await cdp.evaluate(`document.querySelector('[data-testid="process-tab"]').click()`)
      await cdp.waitFor(`new URL(location.href).searchParams.get('row') === null && document.querySelector('[data-testid="inspector"]') === null`, `${viewport.kind} selection cleared before the shared Chart`)
      await cdp.evaluate(`document.querySelector('[data-testid="charts-toggle"]').click()`)
      await cdp.waitFor(`new URL(location.href).searchParams.get('panel') === 'chart' && document.querySelector('[data-testid="inspector-chart"] canvas') !== null`, `${viewport.kind} Chart Inspector`)
      await settleLayout(cdp)
      for (const locale of ["ru", "en"]) {
        await cdp.evaluate(`document.querySelector('[data-testid="locale-${locale}"]').click()`)
        await cdp.waitFor(`document.documentElement.lang === "${locale}"`, `${viewport.kind} ${locale} chart clock`)
        assert.equal(await cdp.evaluate(`[...document.querySelectorAll('[data-testid="cursor-time"], [data-testid="cursor-row-time"], .snapshot-time')].filter((node) => { const rect = node.getBoundingClientRect(); return getComputedStyle(node).display !== 'none' && rect.width > 0 && rect.height > 0 }).length`), 1, `${viewport.kind} ${locale} charts-on clock`)
      }
      const chartGeometry = await cdp.evaluate(`(() => {
        const dock = document.querySelector('[data-testid="inspector"]')
        const body = dock.querySelector('.inspector-body')
        const header = dock.querySelector('.inspector-head')
        const title = header.querySelector('strong')
        const rail = body.querySelector('.timeline-rail')
        const picker = body.querySelector('.timeline-metric-picker')
        const select = body.querySelector('[data-testid="timeline-metric-select"]')
        const figure = body.querySelector('.uplot-figure')
        const preview = document.querySelector('.workspace > .timeline-preview')
        const previewRail = preview.querySelector('.timeline-rail')
        const previewLanes = preview.querySelector('.timeline-lanes')
        const previewPicker = preview.querySelector('.timeline-preview-picker')
        const previewTrigger = document.querySelector('[data-testid="charts-toggle"]')
        const rect = (node) => { const box = node.getBoundingClientRect(); return { bottom: box.bottom, height: box.height, left: box.left, right: box.right, top: box.top, width: box.width } }
        const bodyRect = rect(body)
        const headerRect = rect(header)
        const next = [...select.options].find((option) => option.value !== select.value)?.value ?? select.value
        select.value = next
        select.dispatchEvent(new Event('change', { bubbles: true }))
        return {
          body: { ...bodyRect, clientWidth: body.clientWidth, overflowX: getComputedStyle(body).overflowX, scrollbarGutter: getComputedStyle(body).scrollbarGutter, scrollWidth: body.scrollWidth },
          figure: rect(figure),
          header: headerRect,
          headerChildrenInside: [...header.children].every((child) => { const box = child.getBoundingClientRect(); return box.left >= headerRect.left - .5 && box.right <= headerRect.right + .5 && box.top >= headerRect.top - .5 && box.bottom <= headerRect.bottom + .5 }),
          laneButtons: body.querySelectorAll('.lane-label').length,
          optionCount: select.options.length,
          picker: rect(picker),
          preview: {
            ...rect(preview),
            action: rect(previewTrigger),
            actionVisible: previewTrigger.getBoundingClientRect().width > 0 && previewTrigger.getBoundingClientRect().height > 0,
            labelsInside: getComputedStyle(previewLanes).display === 'none' || [...previewLanes.children].every((child) => { const box = child.getBoundingClientRect(); const parent = previewLanes.getBoundingClientRect(); return box.left >= parent.left - .5 && box.right <= parent.right + .5 }),
            lanesDisplay: getComputedStyle(previewLanes).display,
            ownerCount: [preview, ...preview.querySelectorAll('*')].filter((node) => /(auto|scroll)/.test(getComputedStyle(node).overflowX) && node.scrollWidth > node.clientWidth + 1).length,
            pickerDisplay: getComputedStyle(previewPicker).display,
            selectedAccess: previewLanes.querySelector('[data-primary="true"]')?.getAttribute('title') ?? previewPicker.querySelector('[data-testid="timeline-preview-reading"]')?.getAttribute('title'),
          },
          rail: rect(rail),
          selected: next,
          titleFits: title.scrollWidth <= title.clientWidth + 1 && title.scrollHeight <= title.clientHeight + 1,
        }
      })()`)
      await cdp.waitFor(`document.querySelector('[data-testid="timeline-metric-select"]').value === ${JSON.stringify(chartGeometry.selected)}`, `${viewport.kind} metric selection`)
      assert.equal(chartGeometry.body.overflowX, "hidden", `${viewport.kind}: ${JSON.stringify(chartGeometry)}`)
      assert.match(chartGeometry.body.scrollbarGutter, /stable/, `${viewport.kind}: ${JSON.stringify(chartGeometry)}`)
      assert.ok(chartGeometry.body.scrollWidth <= chartGeometry.body.clientWidth + 1, `${viewport.kind}: ${JSON.stringify(chartGeometry)}`)
      assert.equal(chartGeometry.headerChildrenInside, true, `${viewport.kind}: ${JSON.stringify(chartGeometry)}`)
      assert.equal(chartGeometry.titleFits, true, `${viewport.kind}: ${JSON.stringify(chartGeometry)}`)
      assert.ok(chartGeometry.optionCount > 1, `${viewport.kind}: ${JSON.stringify(chartGeometry)}`)
      assert.equal(chartGeometry.laneButtons, 0, `${viewport.kind}: ${JSON.stringify(chartGeometry)}`)
      assert.ok(chartGeometry.picker.left >= chartGeometry.body.left - .5 && chartGeometry.picker.right <= chartGeometry.body.left + chartGeometry.body.clientWidth + .5, `${viewport.kind}: ${JSON.stringify(chartGeometry)}`)
      assert.ok(chartGeometry.figure.right <= chartGeometry.body.left + chartGeometry.body.clientWidth + .5, `${viewport.kind}: ${JSON.stringify(chartGeometry)}`)
      assert.ok(Math.abs(chartGeometry.preview.height - 30) <= .5, `${viewport.kind}: ${JSON.stringify(chartGeometry.preview)}`)
      assert.equal(chartGeometry.preview.ownerCount, 0, `${viewport.kind}: ${JSON.stringify(chartGeometry.preview)}`)
      assert.equal(chartGeometry.preview.actionVisible, true, `${viewport.kind}: ${JSON.stringify(chartGeometry.preview)}`)
      assert.equal(chartGeometry.preview.labelsInside, true, `${viewport.kind}: ${JSON.stringify(chartGeometry.preview)}`)
      assert.match(chartGeometry.preview.selectedAccess, /\S/)
      if (viewport.kind === "phone") {
        // The rail folds below 520px: the plot and its lane picker open at full
        // size from the control bar, which is the only chart affordance there.
        assert.equal(await cdp.evaluate(`getComputedStyle(document.querySelector('.workspace > .timeline-preview .timeline-rail')).display`), "none")
        assert.equal(await cdp.evaluate(`document.querySelectorAll('[data-testid="mobile-controls"] button').length`), 2)
        assert.equal(await cdp.evaluate(`getComputedStyle(document.querySelector('[data-testid="mobile-controls"]')).display`), "flex")
      } else {
        assert.ok(["flex", "grid"].includes(chartGeometry.preview.lanesDisplay), JSON.stringify(chartGeometry.preview))
        assert.equal(chartGeometry.preview.pickerDisplay, "none", JSON.stringify(chartGeometry.preview))
      }
      const legend = await cdp.evaluate(`(() => {
        const figure = document.querySelector('[data-testid="inspector-chart"] .uplot-figure')
        const labels = figure.querySelector('.chart-series-labels')
        const current = figure.querySelector('.chart-current')
        const rect = (node) => { const box = node.getBoundingClientRect(); return { bottom: box.bottom, height: box.height, left: box.left, right: box.right, top: box.top, width: box.width } }
        const labelRect = rect(labels)
        const currentRect = rect(current)
        return {
          childrenInside: [...labels.children].every((child) => { const box = child.getBoundingClientRect(); return box.left >= labelRect.left - .5 && box.right <= labelRect.right + .5 }),
          current: currentRect,
          currentInside: currentRect.left >= rect(figure).left - .5 && currentRect.right <= rect(figure).right + .5,
          labels: labelRect,
          overflowX: getComputedStyle(labels).overflowX,
          rowsSeparated: labelRect.bottom <= currentRect.top + .5,
          scrollWidth: labels.scrollWidth,
          clientWidth: labels.clientWidth,
        }
      })()`)
      assert.equal(legend.overflowX, "hidden", `${viewport.kind}: ${JSON.stringify(legend)}`)
      assert.ok(legend.scrollWidth <= legend.clientWidth + 1, `${viewport.kind}: ${JSON.stringify(legend)}`)
      assert.equal(legend.childrenInside, true, `${viewport.kind}: ${JSON.stringify(legend)}`)
      assert.equal(legend.currentInside, true, `${viewport.kind}: ${JSON.stringify(legend)}`)
      assert.equal(legend.rowsSeparated, true, `${viewport.kind}: ${JSON.stringify(legend)}`)
      const fixedHeader = await cdp.evaluate(`(() => { const body = document.querySelector('.inspector-body'); const header = document.querySelector('.inspector-head'); const before = header.getBoundingClientRect().top; body.scrollTop = body.scrollHeight; return { after: header.getBoundingClientRect().top, before } })()`)
      assert.ok(Math.abs(fixedHeader.after - fixedHeader.before) <= .5, `${viewport.kind}: ${JSON.stringify(fixedHeader)}`)
      await cdp.evaluate(`document.querySelector('.inspector-close').click()`)
      await cdp.waitFor(`document.querySelector('[data-testid="inspector"]') === null && new URL(location.href).searchParams.get('row') === null && new URL(location.href).searchParams.get('panel') === null`, `${viewport.kind} closed Inspector`)
    }
    await cdp.send("Emulation.setDeviceMetricsOverride", { deviceScaleFactor: 1, height: 800, mobile: false, width: 1280 })
    await cdp.send("Page.navigate", { url: `${origin}/?at=${AT}&view=processes&lens=tree` })
    await cdp.waitFor(`document.querySelector('[data-testid="lens-tree"]')?.getAttribute('aria-pressed') === 'true' && document.querySelectorAll('[data-testid="process-table"] .entity-row').length > 10`, "the Process Tree")
    await cdp.evaluate(`document.querySelector('[data-testid="locale-ru"]').click()`)
    await cdp.waitFor(`document.documentElement.lang === 'ru'`, "the Russian Process Tree")
    await settleLayout(cdp)
    const treeGeometry = await cdp.evaluate(`(() => {
      const table = document.querySelector('[data-testid="process-table"]')
      const headers = [...table.querySelectorAll('[role="columnheader"]')]
      const names = headers.map((header) => header.querySelector('.entity-sort span')?.textContent.trim() ?? '')
      const pid = headers[names.indexOf('PID')]
      const command = headers[names.indexOf('Command')]
      const user = headers[names.indexOf('User')]
      const state = headers[names.indexOf('STAT')]
      const start = headers[names.indexOf('START')]
      const row = [...table.querySelectorAll('.entity-row')].find((candidate) => candidate.textContent.includes('2686712'))
      const cells = [...row.querySelectorAll('[role="cell"]')]
      const startValue = cells[names.indexOf('START')].querySelector('span')
      const activity = document.querySelector('.process-workspace .ga-act').getBoundingClientRect()
      const summary = document.querySelector('.process-summary-inline')
      const tableBounds = document.querySelector('.process-workspace .ga-tbl').getBoundingClientRect()
      return {
        divider: getComputedStyle(summary).borderLeftWidth,
        gap: tableBounds.top - activity.bottom,
        pidWidth: pid.getBoundingClientRect().width,
        commandWidth: command.getBoundingClientRect().width,
        stateWidth: state.getBoundingClientRect().width,
        start: { clipped: startValue.scrollWidth > startValue.clientWidth + 1, text: startValue.textContent, width: start.getBoundingClientRect().width },
        userWidth: user.getBoundingClientRect().width,
      }
    })()`)
    assert.ok(Math.abs(treeGeometry.pidWidth - 82) <= 1, JSON.stringify(treeGeometry))
    assert.ok(treeGeometry.commandWidth >= 560 && treeGeometry.commandWidth <= 640, JSON.stringify(treeGeometry))
    assert.ok(Math.abs(treeGeometry.userWidth - 88) <= 1, JSON.stringify(treeGeometry))
    assert.ok(Math.abs(treeGeometry.stateWidth - 62) <= 1, JSON.stringify(treeGeometry))
    assert.ok(Math.abs(treeGeometry.start.width - 92) <= 1, JSON.stringify(treeGeometry))
    assert.equal(treeGeometry.start.clipped, false, JSON.stringify(treeGeometry))
    // ps prints the clock inside the shown day and the civil date before it.
    assert.match(treeGeometry.start.text, /^(?:\d{2}:\d{2}|\d{2}\.\d{2}\.\d{4})$/)
    assert.equal(treeGeometry.divider, "0px", JSON.stringify(treeGeometry))
    assert.ok(treeGeometry.gap >= 7 && treeGeometry.gap <= 9, JSON.stringify(treeGeometry))
    await cdp.evaluate(`(() => {
      const input = document.querySelector('[data-testid="table-filter"]')
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(input, 'user:postgres')
      input.dispatchEvent(new Event('input', { bubbles: true }))
      input.form.requestSubmit()
    })()`)
    await cdp.waitFor(`document.querySelectorAll('[data-testid="process-table"] .entity-row').length === 2`, "the filtered Process Tree with its parent")
    const treeLabels = await cdp.evaluate(`[...document.querySelectorAll('[data-testid="process-table"] .entity-row')].map((row) => row.getAttribute('aria-label'))`)
    assert.match(treeLabels[0], /корневой процесс/)
    assert.match(treeLabels[1], /дочерний процесс PID 2686800, уровень 1/)
    await cdp.send("Emulation.setDeviceMetricsOverride", { deviceScaleFactor: 1, height: 800, mobile: false, width: 1280 })
    await cdp.send("Page.navigate", { url: `${origin}/?at=${AT}&view=pg.activity&panel=chart` })
    await cdp.waitFor(`document.querySelector('[data-testid="pg-activity-table"]') !== null && document.querySelector('[data-testid="inspector-chart"] canvas') !== null`, "exact adjacent PostgreSQL Chart state")
    await cdp.evaluate(`(() => {
      const style = document.createElement('style')
      style.textContent = '#classic-scrollbar-sentinel::-webkit-scrollbar,.timeline-lanes::-webkit-scrollbar{height:15px;width:15px}'
      document.head.append(style)
      const sentinel = document.createElement('div')
      sentinel.id = 'classic-scrollbar-sentinel'
      sentinel.style.cssText = 'position:fixed;left:-1000px;top:0;width:40px;height:30px;overflow:scroll'
      sentinel.innerHTML = '<div style="width:80px;height:1px"></div>'
      document.body.append(sentinel)
    })()`)
    await settleLayout(cdp)
    const classicPreview = await cdp.evaluate(`(() => {
      const preview = document.querySelector('.workspace > .timeline-preview')
      const rail = preview.querySelector('.timeline-rail')
      const lanes = preview.querySelector('.timeline-lanes')
      const trigger = document.querySelector('[data-testid="charts-toggle"]')
      const sentinel = document.querySelector('#classic-scrollbar-sentinel')
      const rect = (node) => { const box = node.getBoundingClientRect(); return { bottom: box.bottom, height: box.height, left: box.left, right: box.right, top: box.top, width: box.width } }
      const laneRect = rect(lanes)
      const railRect = rect(rail)
      return {
        actionVisible: rect(trigger).width > 0 && rect(trigger).height > 0,
        actionWidth: rect(trigger).width,
        classicRail: sentinel.offsetHeight - sentinel.clientHeight,
        height: rect(preview).height,
        labelsInside: [...lanes.children].every((child) => { const box = child.getBoundingClientRect(); return box.left >= laneRect.left - .5 && box.right <= laneRect.right + .5 }),
        laneClientWidth: lanes.clientWidth,
        laneOverflowX: getComputedStyle(lanes).overflowX,
        laneScrollWidth: lanes.scrollWidth,
        ownerCount: [preview, ...preview.querySelectorAll('*')].filter((node) => /(auto|scroll)/.test(getComputedStyle(node).overflowX) && node.scrollWidth > node.clientWidth + 1).length,
        panel: new URL(location.href).searchParams.get('panel'),
        url: location.href,
      }
    })()`)
    assert.equal(classicPreview.classicRail, 15, JSON.stringify(classicPreview))
    assert.equal(classicPreview.panel, "chart", JSON.stringify(classicPreview))
    assert.match(classicPreview.url, /view=pg\.activity/)
    assert.ok(Math.abs(classicPreview.height - 30) <= .5, JSON.stringify(classicPreview))
    assert.ok(["hidden", "visible"].includes(classicPreview.laneOverflowX), JSON.stringify(classicPreview))
    assert.ok(classicPreview.laneScrollWidth <= classicPreview.laneClientWidth + 1, JSON.stringify(classicPreview))
    assert.equal(classicPreview.ownerCount, 0, JSON.stringify(classicPreview))
    assert.equal(classicPreview.labelsInside, true, JSON.stringify(classicPreview))
    assert.equal(classicPreview.actionVisible, true, JSON.stringify(classicPreview))
    assert.ok(classicPreview.actionWidth > 0, JSON.stringify(classicPreview))
    await cdp.evaluate(`document.querySelectorAll('.source-tabs button')[0].click()`)
    await cdp.waitFor(`document.querySelector('[data-testid="use-toggle-disk"]') !== null`, "Host resource table")
    await cdp.evaluate(`(() => { const toggle = document.querySelector('[data-testid="use-toggle-disk"]'); if (toggle && toggle.getAttribute("aria-expanded") !== "true") toggle.click() })()`)
    await cdp.waitFor(`document.querySelector('[data-testid="system-group-chart-disk"] .uplot-figure') !== null`, "the inline Disk chart")
    assert.equal(await cdp.evaluate(`document.querySelector('[data-testid="inspector"]') === null`), true)
    await cdp.evaluate(`document.querySelectorAll('.source-tabs button')[2].click()`)
    await cdp.waitFor(`document.querySelectorAll('.section-bar__tabs button').length > 1`, "PostgreSQL tabs")
    await cdp.evaluate(`document.querySelectorAll('.section-bar__tabs button')[1].click()`)
    await cdp.waitFor(`document.querySelector('[data-testid="pg-activity-table"] .entity-row') !== null`, "PostgreSQL Activity table")
    // The recorded vacuum lives on its own tab: one episode row whose phase
    // chip carries the fixed risk of its phase name.
    await cdp.evaluate(`[...document.querySelectorAll('.section-bar__tabs button')].find((tab) => tab.textContent === 'Vacuum').click()`)
    await cdp.waitFor(`document.querySelector('[data-testid="pg-vacuum-table"] .entity-row') !== null`, "PostgreSQL Vacuum table")
    const vacuumRow = await cdp.evaluate(`(() => {
      const chip = [...document.querySelectorAll('[data-testid="pg-vacuum-table"] .vacuum-chip')].find((node) => ["ordinary", "heavy", "dangerous"].includes(node.getAttribute('data-risk')))
      const cells = [...document.querySelectorAll('[data-testid="pg-vacuum-table"] .entity-row [role="cell"]')].map((cell) => cell.textContent)
      return { cells, phase: chip?.textContent ?? null, risk: chip?.getAttribute('data-risk') ?? null, view: new URL(location.href).searchParams.get('view') }
    })()`)
    assert.equal(vacuumRow.view, "pg.vacuum", JSON.stringify(vacuumRow))
    assert.equal(vacuumRow.phase, "vacuuming heap", JSON.stringify(vacuumRow))
    assert.equal(vacuumRow.risk, "heavy", JSON.stringify(vacuumRow))
    // The relation name arrives already resolved on the row: no lookup, no
    // bare OID anywhere in the rendered row.
    assert.ok(vacuumRow.cells.some((cell) => cell.includes("operators.public.bulk_events")), JSON.stringify(vacuumRow))
    assert.equal(vacuumRow.cells.some((cell) => cell.includes("relid=")), false, JSON.stringify(vacuumRow))
    // Progress is a sparkline beside its percent, not a number crammed with
    // the sizes; the raw Inspector block never repeats the OID either.
    assert.ok(await cdp.evaluate(`document.querySelector('[data-testid="pg-vacuum-table"] .vacuum-progress-spark') !== null`))
    await cdp.evaluate(`document.querySelector('[data-testid="pg-vacuum-table"] .entity-row').click()`)
    await cdp.waitFor(`document.querySelector('[data-testid="pg-detail"]') !== null`, "PostgreSQL Vacuum detail")
    const detailText = await cdp.evaluate(`document.querySelector('[data-testid="pg-detail"]').textContent`)
    assert.doesNotMatch(detailText, /OID/)
    await cdp.evaluate(`[...document.querySelectorAll('.section-bar__tabs button')].find((tab) => tab.textContent === 'Activity').click()`)
    await cdp.waitFor(`document.querySelector('[data-testid="pg-activity-table"] .entity-row') !== null`, "PostgreSQL Activity table again")
    await cdp.send("Emulation.setDeviceMetricsOverride", { deviceScaleFactor: 1, height: 800, mobile: false, width: 1024 })
    await cdp.evaluate(`(() => { const button = document.querySelector('[data-testid="column-mode"]'); if (button?.getAttribute('aria-pressed') !== 'true') button?.click() })()`)
    await cdp.waitFor(`(() => { const node = document.querySelector('[data-testid="pg-activity-table"] .entity-scroll'); return node !== null && node.scrollWidth > node.clientWidth })()`, "the all-column Activity seam")
    await cdp.evaluate(`(() => {
      const input = document.querySelector('[data-testid="table-filter"]')
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(input, 'pid:3000')
      input.dispatchEvent(new Event('input', { bubbles: true }))
      input.form.requestSubmit()
    })()`)
    await cdp.waitFor(`document.querySelectorAll('[data-testid="pg-activity-table"] .entity-row').length === 1 && document.querySelector('[data-testid="pg-entity-layout"]').dataset.contentSized === 'true'`, "filtered sparse PostgreSQL Activity")
    const sparseBefore = await cdp.evaluate(sparsePostgresGeometry())
    assert.equal(sparseBefore.activity.contentSized, true, JSON.stringify(sparseBefore))
    assert.ok(sparseBefore.activity.scrollHeight <= sparseBefore.activity.scrollContentHeight + 15, JSON.stringify(sparseBefore))
    assert.ok(sparseBefore.activity.horizontal, JSON.stringify(sparseBefore))
    assert.equal(sparseBefore.activity.scrollAxis, "horizontal", JSON.stringify(sparseBefore))
    assert.equal(sparseBefore.activity.overflowX, "auto", JSON.stringify(sparseBefore))
    assert.equal(sparseBefore.activity.overflowY, "hidden", JSON.stringify(sparseBefore))
    assert.equal(sparseBefore.activity.vertical, false, JSON.stringify(sparseBefore))
    assert.equal(sparseBefore.activity.allRowsFit, true, JSON.stringify(sparseBefore))
    await cdp.evaluate(`document.querySelector('[data-testid="charts-toggle"]').click()`)
    await cdp.waitFor(`new URL(location.href).searchParams.get('panel') === 'chart' && document.querySelector('[data-testid="inspector-chart"] canvas') !== null`, "sparse PostgreSQL Chart Inspector")
    await cdp.evaluate(`(() => { const scroll = document.querySelector('[data-testid="pg-activity-table"] .entity-scroll'); scroll.scrollLeft = scroll.scrollWidth })()`)
    await settleLayout(cdp)
    const sparseSeam = await cdp.evaluate(sparsePostgresSeamGeometry())
    assert.equal(sparseSeam.panel, "chart", JSON.stringify(sparseSeam))
    assert.equal(sparseSeam.axis, "horizontal", JSON.stringify(sparseSeam))
    assert.equal(sparseSeam.overflowX, "auto", JSON.stringify(sparseSeam))
    assert.equal(sparseSeam.overflowY, "hidden", JSON.stringify(sparseSeam))
    assert.equal(sparseSeam.vertical, false, JSON.stringify(sparseSeam))
    assert.equal(sparseSeam.horizontal, true, JSON.stringify(sparseSeam))
    assert.equal(sparseSeam.allRowsFit, true, JSON.stringify(sparseSeam))
    assert.ok(sparseSeam.scrollLeft >= sparseSeam.scrollWidth - (sparseSeam.clientRight - sparseSeam.scroll.left) - 1, JSON.stringify(sparseSeam))
    assert.ok(sparseSeam.headerEndGap >= 7 && sparseSeam.headerEndGap <= 9, JSON.stringify(sparseSeam))
    assert.ok(sparseSeam.cellEndGap >= 7 && sparseSeam.cellEndGap <= 9, JSON.stringify(sparseSeam))
    assert.ok(sparseSeam.seamGap >= 6, JSON.stringify(sparseSeam))
    assert.ok(sparseSeam.chartToSplitter >= 6, JSON.stringify(sparseSeam))
    await cdp.evaluate(`document.querySelector('.inspector-close').click()`)
    await cdp.waitFor(`new URL(location.href).searchParams.get('panel') === null && document.querySelector('[data-testid="inspector"]') === null`, "sparse Chart Inspector close")
    await cdp.evaluate(`document.querySelector('[data-testid="pg-activity-table"] .entity-row').click()`)
    await cdp.waitFor(`document.querySelector('[data-testid="inspector-detail"] [data-testid="pg-detail"]') !== null`, "PostgreSQL detail in shared Inspector")
    assert.equal(await cdp.evaluate(`document.querySelectorAll('[data-testid="inspector"]').length === 1 && document.querySelector('[data-testid="inspector"] [data-testid="pg-detail"]') !== null`), true)
    const sparseOpened = await cdp.evaluate(sparsePostgresGeometry())
    assert.ok(Math.abs(sparseOpened.activity.height - sparseBefore.activity.height) <= 1, JSON.stringify({ sparseBefore, sparseOpened }))
    await cdp.evaluate(`document.querySelector('.inspector-close').click(); document.querySelectorAll('.source-tabs button')[3].click()`)
    await cdp.waitFor(`document.querySelector('[data-testid="event-mark"] button') !== null`, "Events threshold marks")
    assert.equal(await cdp.evaluate(`document.querySelector('[data-testid="inspector"]') === null`), true)
    await cdp.evaluate(`document.querySelector('[data-testid="event-mark"] > button').click()`)
    await cdp.waitFor(`document.querySelector('[data-testid="event-mark-crossing"]') !== null`, "the grouped crossings of one mark")
    await cdp.evaluate(`document.querySelector('[data-testid="event-mark-crossing"]').click()`)
    await cdp.waitFor(`document.querySelector('[data-testid="events-console"]') === null`, "a threshold mark leaves the Events console")
    assert.deepEqual(page.errors, [])
    assert.deepEqual(page.external, [])
  } finally {
    socket?.close()
    await stopBrowser(browser)
    await new Promise((resolve) => server.close(resolve))
    await removeBrowserProfile(profile)
  }
})
