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
import { hoverContractChart, settleLayout } from "./artifact-geometry.mjs"
import {
  answerHeatmap,
  answerSnapshotNeighbor,
  cgroupSnapshotRecords,
  layout,
  row,
  systemIndexRecords,
  systemSnapshotRecords,
  timelineRecords,
} from "./artifact-records.mjs"
import {
  healthContractTimeline,
  healthMetadataRecords,
  productionSystemHistoryRecords,
  productionSystemSnapshotRecords,
  productionSystemTimeline,
} from "./artifact-system-records.mjs"

test("held first Host snapshot reserves local request frames and renders container rows without redundant snapshots", { timeout: 90_000 }, async () => {
  const html = gunzipSync(await readFile(ARTIFACT))
  const authState = { valid: true }
  const systemSeries = new Set(systemIndexRecords(String(AT)).map(({ series }) => series))
  const extraSections = [{
    logical_name: "os_meminfo", physical_name: "os_meminfo", type_id: "1104001",
    implementation: "linux", source_family: "system", rows: "1", bytes: "128",
  }, {
    logical_name: "os_diskstats", physical_name: "os_diskstats", type_id: "1108001",
    implementation: "linux", source_family: "system", rows: "1", bytes: "256",
  }, {
    logical_name: "os_mountinfo", physical_name: "os_mountinfo", type_id: "1112002",
    implementation: "linux", source_family: "system", rows: "1", bytes: "256",
  }, {
    logical_name: "os_netdev", physical_name: "os_netdev", type_id: "1106001",
    implementation: "linux", source_family: "system", rows: "1", bytes: "256",
  }]
  const timeline = timelineRecords(HOUR, true)
    .filter((record) => record.record !== "point" || !systemSeries.has(record.series))
    .map((record) => record.record === "finished_segment" ? { ...record, sections: [...record.sections, ...extraSections] } : record)
  const requests = []
  let initial = true
  let initialHost = null
  let failedHost = null
  let heldLanes = null
  let holdAfterMemory = false
  let heldAfterMemory = null
  let readyAt = 0
  const primaryRecords = (at, target) => [
    ...systemSnapshotRecords(true, at).map((record) => record.record === "row" && record.type_id === "1108001"
      ? { ...record, values: record.values.map((stored, index) => index === 3 ? `device_${target}` : stored) }
      : record),
    layout("1112002", "os_mountinfo", ["ts", "major", "minor", "mount_point", "root", "fstype", "source", "is_k8s_infra", "total_bytes", "free_bytes", "total_inodes", "available_inodes", "scope"]),
    row("1112002", `mount-${target}`, [String(at), 8, 0, `/data-${target}`, "/", "ext4", `/dev/${target}`, false, 8_388_608, 4_194_304, 8_192, 7_168, 0], at),
    layout("1106001", "os_netdev", ["ts", "iface", "rx_bytes", "tx_bytes", "rx_packets", "tx_packets", "rx_errs", "tx_errs", "rx_drop", "tx_drop", "scope"]),
    row("1106001", `net-${target}`, [String(at), `interface_${target}`, 1000, 2000, 10, 20, 0, 0, 0, 0, 2], at),
  ]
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
    if (url.pathname === "/api/hour") {
      if (url.searchParams.get("part") === "lanes") {
        heldLanes = response
        return
      }
      return ndjson(response, url.searchParams.has("section") ? [] : timeline)
    }
    if (url.pathname === `/api/segments/${SEGMENT}/snapshot`) {
      const at = Number(url.searchParams.get("at") ?? AT)
      const sections = url.searchParams.getAll("section")
      if (at === AFTER_AT && sections.includes("os_cgroup_memory") && holdAfterMemory) {
        heldAfterMemory = { response, url }
        return
      }
      if (sections.includes("os_cpu")) {
        if (at === AT && initial) {
          initialHost = response
          return
        }
        if (at === BEFORE_AT) {
          failedHost = response
          return
        }
        const target = at === AFTER_AT ? "A" : `B${readyAt += 1}`
        return ndjson(response, [
          ...primaryRecords(at, target),
          ...(sections.some((section) => section.startsWith("os_cgroup")) ? cgroupSnapshotRecords(url) : []),
        ])
      }
      if (sections.some((section) => section.startsWith("os_cgroup"))) {
        return ndjson(response, cgroupSnapshotRecords(url))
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
  if (address === null || typeof address === "string") throw new Error("Host request-state server has no TCP address")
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
      const lateSignals = new WeakSet()
      const nativeFetch = window.fetch.bind(window)
      const nativeAbort = AbortController.prototype.abort
      window.fetch = (input, init = {}) => {
        const requestUrl = new URL(input instanceof Request ? input.url : String(input), location.href)
        if (requestUrl.pathname.endsWith("/snapshot")
          && requestUrl.searchParams.get("at") === "${AFTER_AT}"
          && requestUrl.searchParams.getAll("section").length === 1
          && requestUrl.searchParams.get("section") === "os_cgroup_memory"
          && init.signal !== undefined) lateSignals.add(init.signal)
        return nativeFetch(input, init)
      }
      AbortController.prototype.abort = function(reason) {
        if (lateSignals.has(this.signal)) {
          window.__lateHostAbortSuppressed = (window.__lateHostAbortSuppressed ?? 0) + 1
          return
        }
        return nativeAbort.call(this, reason)
      }
    })()` })
    await cdp.send("Emulation.setDeviceMetricsOverride", { deviceScaleFactor: 1, height: 900, mobile: false, width: 800 })
    await cdp.send("Network.setCookie", { name: "kronika_session", url: origin, value: SESSION_COOKIE.slice(SESSION_COOKIE.indexOf("=") + 1) })
    await cdp.send("Page.navigate", { url: `${origin}/?at=${AT}&view=host.overview` })
    await waitForRequests(() => initialHost !== null)
    await cdp.waitFor(`document.querySelector('[data-testid="system-request-state"]')?.getAttribute('aria-busy') === 'true'`, "the first Host request frame", 15_000)
    await cdp.waitFor(`document.querySelector('[data-testid="use-toggle-disk"]') !== null`, "the pending disk ledger row", 15_000)
    await cdp.evaluate(`document.querySelector('[data-testid="use-toggle-disk"]').click()`)
    await cdp.waitFor(`document.querySelector('[data-testid="host-storage-modes"]') !== null`, "the pending storage modes")
    await cdp.evaluate(`document.querySelectorAll('[data-testid="host-storage-modes"] button')[2].click()`)
    await cdp.waitFor(`document.querySelector('[data-testid="storage-topology-request-state"]')?.getAttribute('aria-busy') === 'true'`, "the pending storage topology frame")
    await cdp.evaluate(`(() => {
      window.__hostRequestFrames = {
        system: document.querySelector('[data-testid="system-request-state"]'),
        topology: document.querySelector('[data-testid="storage-topology-request-state"]'),
      }
      return true
    })()`)

    const frameState = () => cdp.evaluate(`(() => {
      const read = (name, selector) => {
        const node = document.querySelector(selector)
        if (node === null) return null
        const box = node.getBoundingClientRect()
        return {
          busy: node.getAttribute('aria-busy'),
          box: { bottom: box.bottom, height: box.height, left: box.left, right: box.right, top: box.top, width: box.width },
          live: node.querySelector('[role="status"]')?.getAttribute('aria-live') ?? null,
          progress: node.querySelector('progress') !== null,
          role: node.querySelector('[role="status"], [role="alert"]')?.getAttribute('role') ?? null,
          same: window.__hostRequestFrames[name] === node,
          text: node.textContent.trim(),
        }
      }
      return {
        overflow: document.documentElement.scrollWidth > document.documentElement.clientWidth,
        surfaceText: document.querySelector('.system-main').textContent,
        system: read('system', '[data-testid="system-request-state"]'),
        topology: read('topology', '[data-testid="storage-topology-request-state"]'),
      }
    })()`)
    const copy = {
      en: { empty: "No system metrics in the selected hour", error: "Could not load rows.", loading: "Loading rows…", notRecorded: "Not recorded this hour", topology: "No data in the selected hour" },
      ru: { empty: "В выбранном часу нет системных показателей", error: "Не удалось загрузить строки.", loading: "Загружаем строки…", notRecorded: "Не записаны за этот час", topology: "В выбранном часу нет данных" },
    }
    const pending = {}
    for (const locale of ["ru", "en"]) {
      await cdp.evaluate(`document.querySelector('[data-testid="locale-${locale}"]').click()`)
      await cdp.waitFor(`document.documentElement.lang === "${locale}"`, `${locale} Host loading copy`)
      pending[locale] = {}
      for (const width of [800, 1280]) {
        await cdp.send("Emulation.setDeviceMetricsOverride", { deviceScaleFactor: 1, height: 900, mobile: false, width })
        await settleLayout(cdp)
        const measured = await frameState()
        assert.equal(measured.overflow, false, `${locale} ${width}px pending overflow`)
        assert.equal(measured.surfaceText.includes(copy[locale].empty), false, `${locale} ${width}px pending Host empty copy`)
        assert.equal(measured.surfaceText.includes(copy[locale].topology), false, `${locale} ${width}px pending topology empty copy`)
        for (const frame of [measured.system, measured.topology]) {
          assert.equal(frame.busy, "true", `${locale} ${width}px pending busy`)
          assert.equal(frame.live, "polite", `${locale} ${width}px pending live region`)
          assert.equal(frame.progress, true, `${locale} ${width}px pending progress`)
          assert.equal(frame.role, "status", `${locale} ${width}px pending role`)
          assert.equal(frame.text, copy[locale].loading, `${locale} ${width}px pending copy`)
          assert.equal(frame.box.height, 72, `${locale} ${width}px pending height`)
        }
        pending[locale][width] = measured
      }
    }

    const response = initialHost
    initialHost = null
    initial = false
    ndjson(response, [])
    await waitForRequests(() => heldLanes !== null)
    await cdp.waitFor(`document.querySelector('.system-main')?.textContent.includes('Not recorded this hour') === true`, "the authoritative empty Host result", 15_000)
    const ready = {}
    for (const locale of ["ru", "en"]) {
      await cdp.evaluate(`document.querySelector('[data-testid="locale-${locale}"]').click()`)
      await cdp.waitFor(`document.documentElement.lang === "${locale}"`, `${locale} Host empty copy`)
      ready[locale] = {}
      for (const width of [800, 1280]) {
        await cdp.send("Emulation.setDeviceMetricsOverride", { deviceScaleFactor: 1, height: 900, mobile: false, width })
        await settleLayout(cdp)
        const measured = await frameState()
        assert.equal(measured.overflow, false, `${locale} ${width}px ready overflow`)
        assert.equal(measured.system, null, `${locale} ${width}px obsolete Host placeholder`)
        assert.ok(measured.surfaceText.includes(copy[locale].notRecorded), `${locale} ${width}px honest unrecorded metrics`)
        assert.equal(measured.topology.text, copy[locale].topology, `${locale} ${width}px topology empty copy`)
        assert.equal(measured.topology.busy, "false", `${locale} ${width}px ready busy`)
        assert.equal(measured.topology.progress, false, `${locale} ${width}px ready progress`)
        assert.equal(measured.topology.role, null, `${locale} ${width}px ready role`)
        assert.equal(measured.topology.same, true, `${locale} ${width}px stable node`)
        for (const edge of ["bottom", "height", "left", "top"]) {
          assert.ok(Math.abs(measured.topology.box[edge] - pending[locale][width].topology.box[edge]) <= 1, `${locale} ${width}px topology.${edge}: ${JSON.stringify({ pending: pending[locale][width], ready: measured })}`)
        }
        for (const edge of ["right", "width"]) {
          const growth = measured.topology.box[edge] - pending[locale][width].topology.box[edge]
          assert.ok(growth >= -1 && growth <= 16, `${locale} ${width}px topology.${edge} scrollbar adjustment: ${JSON.stringify({ pending: pending[locale][width], ready: measured })}`)
        }
        ready[locale][width] = measured
      }
    }

    await cdp.evaluate(`window.dispatchEvent(new KeyboardEvent("keydown", { bubbles: true, cancelable: true, key: "ArrowLeft" }))`)
    await cdp.waitFor(`new URL(location.href).searchParams.get("at") === "${BEFORE_AT}"`, "the failed Host target")
    await waitForRequests(() => failedHost !== null)
    await cdp.waitFor(`document.querySelector('[data-testid="system-request-state"]')?.getAttribute('aria-busy') === 'true'`, "the failed target pending state")
    await cdp.evaluate(`(() => {
      window.__hostRequestFrames = {
        system: document.querySelector('[data-testid="system-request-state"]'),
        topology: document.querySelector('[data-testid="storage-topology-request-state"]'),
      }
    })()`)
    const failedPending = {}
    for (const locale of ["ru", "en"]) {
      await cdp.evaluate(`document.querySelector('[data-testid="locale-${locale}"]').click()`)
      await cdp.waitFor(`document.documentElement.lang === "${locale}"`, `${locale} Host failure pending copy`)
      failedPending[locale] = {}
      for (const width of [800, 1280]) {
        await cdp.send("Emulation.setDeviceMetricsOverride", { deviceScaleFactor: 1, height: 900, mobile: false, width })
        await settleLayout(cdp)
        const measured = await frameState()
        assert.equal(measured.overflow, false, `${locale} ${width}px failure pending overflow`)
        assert.equal(measured.surfaceText.includes(copy[locale].empty), false, `${locale} ${width}px failure pending Host empty copy`)
        assert.equal(measured.surfaceText.includes(copy[locale].topology), false, `${locale} ${width}px failure pending topology empty copy`)
        for (const name of ["system", "topology"]) {
          assert.equal(measured[name].busy, "true", `${locale} ${width}px failure pending busy`)
          assert.equal(measured[name].live, "polite", `${locale} ${width}px failure pending live region`)
          assert.equal(measured[name].progress, true, `${locale} ${width}px failure pending progress`)
          assert.equal(measured[name].role, "status", `${locale} ${width}px failure pending role`)
          assert.equal(measured[name].text, copy[locale].loading, `${locale} ${width}px failure pending copy`)
        }
        failedPending[locale][width] = measured
      }
    }
    const failedResponse = failedHost
    failedHost = null
    brokenNdjson(failedResponse)
    await cdp.waitFor(`document.querySelector('[data-testid="system-request-state"] [role="alert"]') !== null && document.querySelector('[data-testid="storage-topology-request-state"] [role="alert"]') !== null`, "the local Host failure states", 15_000)
    const failed = {}
    for (const locale of ["ru", "en"]) {
      await cdp.evaluate(`document.querySelector('[data-testid="locale-${locale}"]').click()`)
      await cdp.waitFor(`document.documentElement.lang === "${locale}"`, `${locale} Host failure copy`)
      failed[locale] = {}
      for (const width of [800, 1280]) {
        await cdp.send("Emulation.setDeviceMetricsOverride", { deviceScaleFactor: 1, height: 900, mobile: false, width })
        await settleLayout(cdp)
        const measured = await frameState()
        assert.equal(measured.overflow, false, `${locale} ${width}px failure overflow`)
        assert.equal(measured.surfaceText.includes(copy[locale].empty), false, `${locale} ${width}px failure Host empty copy`)
        assert.equal(measured.surfaceText.includes(copy[locale].topology), false, `${locale} ${width}px failure topology empty copy`)
        for (const name of ["system", "topology"]) {
          assert.equal(measured[name].busy, "false", `${locale} ${width}px failure busy`)
          assert.equal(measured[name].progress, false, `${locale} ${width}px failure progress`)
          assert.equal(measured[name].role, "alert", `${locale} ${width}px failure role`)
          assert.equal(measured[name].text, copy[locale].error, `${locale} ${width}px failure copy`)
          assert.equal(measured[name].same, true, `${locale} ${width}px failure stable node`)
          for (const edge of ["bottom", "height", "left", "right", "top", "width"]) {
            assert.ok(Math.abs(measured[name].box[edge] - failedPending[locale][width][name].box[edge]) <= 1, `${locale} ${width}px failure ${name}.${edge}: ${JSON.stringify({ pending: failedPending[locale][width], failed: measured })}`)
          }
        }
        failed[locale][width] = measured
      }
    }

    ndjson(heldLanes, timeline.filter((record) => record.record === "lane" || record.record === "lane_context"))
    heldLanes = null

    await cdp.evaluate(`window.dispatchEvent(new KeyboardEvent("keydown", { bubbles: true, cancelable: true, key: "ArrowRight" }))`)
    await cdp.waitFor(`new URL(location.href).searchParams.get("at") === "${AT}"`, "the Host target with one cgroup failure")
    await cdp.waitFor(`document.querySelector('[data-testid="cursor-behind"]') === null
      && document.querySelector('[data-testid="use-row-cgroup_cpu"]') !== null
      && document.querySelector('[data-testid="use-row-cgroup_pids"]') !== null
      && document.querySelector('[data-testid="use-cell-cgroup_memory-utilisation"]') !== null`, "the container USE rows", 15_000)
    assert.equal(requests.filter(({ path, query }) => path === `/api/segments/${SEGMENT}/snapshot` && query.includes("os_cgroup_memory")).length, 0, "container USE values must not need a duplicate memory snapshot")
    const containerState = await cdp.evaluate(`(() => {
      const table = document.querySelector('[data-testid="use-table"]')
      const cell = (key, column) => document.querySelector('[data-testid="use-cell-' + key + '-' + column + '"]')?.getAttribute("aria-label")
        ?? document.querySelector('[data-testid="use-empty-' + key + '-' + column + '"]')?.textContent
      const cells = (key) => ["utilisation", "saturation", "errors"].map((column) => cell(key, column))
      return {
        order: [...table.children].flatMap((node) => node.dataset.testid === undefined ? [] : [node.dataset.testid]),
        hostResourcesPresent: ["cpu", "memory", "disk"].every((key) => document.querySelector('[data-testid="use-toggle-' + key + '"]') !== null),
        network: document.querySelector('[data-testid="use-toggle-network"]') !== null,
        timeline: [...document.querySelectorAll('.timeline-lane-name')].map((node) => node.textContent),
        cgroupTabs: document.querySelector('[data-testid="host-cgroups-modes"]') !== null,
        cells: { cpu: cells("cgroup_cpu"), memory: cells("cgroup_memory"), io: cells("cgroup_io"), pids: cells("cgroup_pids") },
        verdicts: Object.fromEntries(["utilisation", "saturation", "errors"].map((column) => {
          const node = document.querySelector('[data-testid="use-verdict-' + column + '"]')
          return [column, { tag: node?.tagName, text: node?.textContent }]
        })),
        expandedContainer: [...document.querySelectorAll('[data-testid^="use-toggle-cgroup_"]')].filter((node) => node.getAttribute("aria-expanded") === "true").map((node) => node.dataset.testid),
        recordedCopy: table.textContent.includes("Recorded workload"),
      }
    })()`)
    assert.deepEqual(containerState.order, [
      "use-scope-container", "use-group-cgroup_cpu", "use-group-cgroup_memory", "use-group-cgroup_io", "use-group-cgroup_pids",
      "use-scope-namespace", "use-group-network",
      "use-scope-host", "use-group-cpu", "use-group-memory", "use-group-disk",
    ], JSON.stringify(containerState))
    assert.equal(containerState.hostResourcesPresent, true, JSON.stringify(containerState))
    assert.equal(containerState.network, true, JSON.stringify(containerState))
    // The rail is the container's own signal: cgroup shares and pressure, never node-wide /proc lanes.
    assert.deepEqual(containerState.timeline, ["Health", "CPU", "CPU PSI", "Memory", "I/O PSI"], JSON.stringify(containerState))
    assert.equal(containerState.cgroupTabs, false, JSON.stringify(containerState))
    assert.equal(containerState.recordedCopy, false, JSON.stringify(containerState))
    // The container rows are real USE rows read from the collector's own cgroup lanes; none is force-opened
    // (the host row of the auto-selected metric opens as on a machine).
    assert.deepEqual(containerState.expandedContainer, [], JSON.stringify(containerState))
    assert.match(containerState.cells.cpu[0], /^CPU · Utilization · Of limit: 25/, JSON.stringify(containerState.cells))
    assert.match(containerState.cells.cpu[1], /^CPU · Saturation · Throttled: 0.* · CPU PSI: 1\.5/, JSON.stringify(containerState.cells))
    assert.equal(containerState.cells.cpu[2], "—")
    assert.match(containerState.cells.memory[0], /^Memory · Utilization · Of limit: 40/, JSON.stringify(containerState.cells))
    assert.match(containerState.cells.memory[1], /^Memory · Saturation · Memory PSI: 0/, JSON.stringify(containerState.cells))
    assert.match(containerState.cells.memory[2], /^Memory · Errors · OOM kills: 0/, JSON.stringify(containerState.cells))
    assert.match(containerState.cells.io[0], /^I\/O · Utilization · Read: 2(\.0)? KiB\/s · Write: 4(\.0)? KiB\/s/, JSON.stringify(containerState.cells))
    assert.match(containerState.cells.io[1], /^I\/O · Saturation · I\/O PSI: 0/, JSON.stringify(containerState.cells))
    assert.equal(containerState.cells.io[2], "—")
    assert.match(containerState.cells.pids[0], /^Threads · Utilization · Of pids\.max: 3\.1/, JSON.stringify(containerState.cells))
    assert.deepEqual(containerState.cells.pids.slice(1), ["—", "—"])
    // The header is the hour's verdict: the peak share and whose it is, the non-zero pressures, the summed events.
    assert.equal(containerState.verdicts.utilisation.tag, "BUTTON", JSON.stringify(containerState.verdicts))
    assert.match(containerState.verdicts.utilisation.text, /^42% · Storage$/, JSON.stringify(containerState.verdicts))
    assert.equal(containerState.verdicts.saturation.tag, "BUTTON", JSON.stringify(containerState.verdicts))
    assert.match(containerState.verdicts.saturation.text, /CPU PSI 1\.5%/, JSON.stringify(containerState.verdicts))
    assert.deepEqual(containerState.verdicts.errors, { tag: "SPAN", text: "0 over the hour" }, JSON.stringify(containerState.verdicts))
    await cdp.evaluate(`(() => { const toggle = document.querySelector('[data-testid="use-toggle-disk"]'); if (toggle.getAttribute("aria-expanded") === "true") toggle.click() })()`)
    await cdp.waitFor(`document.querySelector('[data-testid="use-toggle-disk"]')?.getAttribute("aria-expanded") === "false"`, "the disk row closed")
    await cdp.evaluate(`document.querySelector('[data-testid="use-verdict-utilisation"]').click()`)
    await cdp.waitFor(`document.querySelector('[data-testid="use-toggle-disk"]')?.getAttribute("aria-expanded") === "true"`, "the verdict opens the row it names")
    const emptyBefore = await cdp.evaluate(`(() => ({
      expanded: document.querySelector('[data-testid="use-toggle-cpu"]').getAttribute('aria-expanded'),
      metric: new URL(location.href).searchParams.get('metric'),
      tag: document.querySelector('[data-testid="use-empty-cpu-errors"]').tagName,
    }))()`)
    await cdp.evaluate(`document.querySelector('[data-testid="use-empty-cpu-errors"]').click()`)
    assert.deepEqual(await cdp.evaluate(`(() => ({
      expanded: document.querySelector('[data-testid="use-toggle-cpu"]').getAttribute('aria-expanded'),
      metric: new URL(location.href).searchParams.get('metric'),
      tag: document.querySelector('[data-testid="use-empty-cpu-errors"]').tagName,
    }))()`), emptyBefore)
    await cdp.evaluate(`document.querySelector('[data-testid="use-cell-disk-utilisation"]').click()`)
    await cdp.waitFor(`new URL(location.href).searchParams.get('metric') === 'disk_busy'
      && document.querySelector('[data-testid="use-toggle-disk"]')?.getAttribute('aria-expanded') === 'true'
      && document.querySelector('[data-testid="use-cell-disk-utilisation"]')?.getAttribute('aria-pressed') === 'true'`, "the exact USE disk action")
    assert.equal(await cdp.evaluate(`document.querySelector('[data-testid="system-group-chart-disk"]') !== null`), true)
    await cdp.evaluate(`document.querySelector('[data-testid="locale-ru"]').click()`)
    await cdp.waitFor(`document.documentElement.lang === "ru"`, "the RU cgroup controls")
    for (const width of [360, 800, 1280]) {
      await cdp.send("Emulation.setDeviceMetricsOverride", { deviceScaleFactor: 1, height: 900, mobile: false, width })
      await settleLayout(cdp)
      const controls = await cdp.evaluate(`(() => ({
        headers: [...document.querySelectorAll('[data-testid="use-table"] > header > span')].map((node) => node.querySelector('.label-help > span')?.textContent.trim() ?? node.textContent.trim()),
        verdictsInside: [...document.querySelectorAll('[data-testid^="use-verdict-"]')].every((node) => {
          const cell = node.parentElement.getBoundingClientRect()
          const box = node.getBoundingClientRect()
          return box.left >= cell.left - 1 && box.right <= cell.right + 1 && box.height > 0
        }),
        errors: document.querySelector('[data-testid="use-verdict-errors"]')?.textContent,
        resources: ['network', 'cpu', 'memory', 'disk'].map((key) => document.querySelector('[data-testid="use-toggle-' + key + '"]').textContent.trim()),
        container: ['cgroup_cpu', 'cgroup_memory', 'cgroup_io', 'cgroup_pids'].map((key) => document.querySelector('[data-testid="use-toggle-' + key + '"]').textContent.trim()),
        scopes: [...document.querySelectorAll('[data-testid^="use-scope-"]')].map((node) => node.textContent.trim()),
        documentOverflow: document.documentElement.scrollWidth > document.documentElement.clientWidth,
      }))()`)
      assert.deepEqual(controls.headers, ["Ресурс", "Использование", "Насыщение", "Ошибки"], `RU ${width}px: ${JSON.stringify(controls)}`)
      assert.deepEqual(controls.scopes, ["Группа cgroup/collector", "Сетевое пространство", "Хост"])
      assert.deepEqual(controls.resources, ["Сеть", "CPU", "Память", "Хранилище"])
      assert.deepEqual(controls.container, ["CPU", "Память", "I/O", "Потоки"])
      assert.equal(controls.errors, "0 за час")
      assert.equal(controls.verdictsInside, true, `RU ${width}px verdicts: ${JSON.stringify(controls)}`)
      assert.equal(controls.documentOverflow, false, `RU ${width}px overflow: ${JSON.stringify(controls)}`)
    }
    await cdp.evaluate(`document.querySelector('[data-testid="locale-en"]').click()`)
    await cdp.waitFor(`document.documentElement.lang === "en"`, "the EN cgroup controls")
    await cdp.send("Emulation.setDeviceMetricsOverride", { deviceScaleFactor: 1, height: 900, mobile: false, width: 800 })
    await cdp.evaluate(`document.querySelector('[data-testid="use-toggle-cgroup_cpu"]').click()`)
    await cdp.waitFor(`document.querySelector('[data-testid="system-os_cgroup_cpu"] .entity-row') !== null`, "the successful cgroup CPU rows")
    assert.equal(await cdp.evaluate(`document.querySelector('[data-testid="system-common-cgroup-path"]')?.textContent`), "/collector", "the CPU row discloses the shared collector cgroup path")
    await cdp.evaluate(`document.querySelector('[data-testid="use-toggle-cgroup_memory"]').click()`)
    await settleLayout(cdp)
    await cdp.waitFor(`document.querySelector('[data-testid="system-os_cgroup_memory"] .entity-row') !== null`, "the successful cgroup memory rows")
    assert.equal(await cdp.evaluate(`document.querySelector('[data-testid="system-common-cgroup-path"]')?.textContent`), "/collector", "the memory row discloses the shared collector cgroup path")
    await cdp.evaluate(`document.querySelector('[data-testid="use-toggle-cgroup_io"]').click()`)
    await cdp.waitFor(`document.querySelector('[data-testid="system-os_cgroup_io"] .entity-row') !== null`, "the successful cgroup I/O rows")
    assert.equal(await cdp.evaluate(`document.querySelector('[data-testid="system-common-cgroup-path"]')?.textContent`), "/collector", "the I/O row discloses the shared collector cgroup path")
    const ioPresentation = await cdp.evaluate(`(() => {
      const table = document.querySelector('[data-testid="system-os_cgroup_io"]')
      return {
        commonPath: document.querySelector('[data-testid="system-common-cgroup-path"]')?.textContent,
        hasPathColumn: [...table.querySelectorAll('.entity-header-cell')].some((node) => node.textContent.trim() === "Cgroup"),
        minCellFont: Math.min(...[...table.querySelectorAll('.entity-header-cell, .entity-cell')].map((node) => Number.parseFloat(getComputedStyle(node).fontSize))),
      }
    })()`)
    assert.deepEqual(ioPresentation, { commonPath: "/collector", hasPathColumn: false, minCellFont: 12 })
    const primaryState = await cdp.evaluate(`({
      emptyCopy: document.querySelector('.system-main').textContent.includes("No system metrics in the selected hour"),
      requestFrame: document.querySelector('[data-testid="system-request-state"]') !== null,
    })`)
    assert.deepEqual(primaryState, { emptyCopy: false, requestFrame: false })
    const failedCgroupRequests = requests.filter(({ path, query }) => {
      const params = new URLSearchParams(query)
      return path === `/api/segments/${SEGMENT}/snapshot` && params.get("at") === String(AT)
        && params.getAll("section").length === 1 && params.get("section") === "os_cgroup_memory"
    })
    assert.equal(failedCgroupRequests.length, 1, "the explicitly selected memory ledger needs one snapshot")

    await cdp.evaluate(`document.querySelector('[data-testid="use-toggle-cgroup_memory"]').click()`)
    await cdp.waitFor(`document.querySelector('[data-testid="system-os_cgroup_memory"] .entity-row') !== null`, "the selected cgroup memory target")
    holdAfterMemory = true
    await cdp.evaluate(`window.dispatchEvent(new KeyboardEvent("keydown", { bubbles: true, cancelable: true, key: "ArrowRight" }))`)
    await cdp.waitFor(`new URL(location.href).searchParams.get("at") === "${AFTER_AT}"`, "the held later cgroup target")
    await waitForRequests(() => heldAfterMemory !== null)
    await cdp.evaluate(`(() => { const toggle = document.querySelector('[data-testid="use-toggle-network"]'); if (toggle.getAttribute("aria-expanded") !== "true") toggle.click() })()`)
    await cdp.waitFor(`document.querySelector('[data-testid="cursor-behind"]') !== null`, "the pending cgroup target must not show the previous hour")
    assert.equal(await cdp.evaluate(`document.querySelector('.system-main').textContent.includes("interface_B1")`), false)
    assert.equal(await cdp.evaluate(`document.querySelector('.system-main').textContent.includes("interface_A")`), false)
    await cdp.evaluate(`window.dispatchEvent(new KeyboardEvent("keydown", { bubbles: true, cancelable: true, key: "ArrowLeft" }))`)
    await cdp.waitFor(`new URL(location.href).searchParams.get("at") === "${AT}"`, "the newest Host target")
    await cdp.waitFor(`document.querySelector('[data-testid="system-os_netdev"]')?.textContent.includes(${JSON.stringify(`interface_B${readyAt}`)}) === true`, "the newest Host snapshot", 15_000)
    const late = heldAfterMemory
    const fields = late.url.searchParams.getAll("field")
    const lateRecords = cgroupSnapshotRecords(late.url).map((record) => record.record === "row"
      ? { ...record, values: record.values.map((value, index) => fields[index] === "cgroup_path" ? "/stale-target-A" : value) }
      : record)
    ndjson(late.response, lateRecords)
    heldAfterMemory = null
    await delay(100)
    await cdp.waitFor(`window.__lateHostAbortSuppressed === 1`, "the delivered late Host response")
    await cdp.evaluate(`(() => { const toggle = document.querySelector('[data-testid="use-toggle-cgroup_memory"]'); if (toggle.getAttribute("aria-expanded") !== "true") toggle.click() })()`)
    await cdp.waitFor(`document.querySelector('[data-testid="system-os_cgroup_memory"] .entity-row') !== null`, "the newest cgroup memory rows")
    assert.equal(await cdp.evaluate(`document.querySelector('[data-testid="system-os_cgroup_memory"]').textContent.includes("stale-target-A")`), false)
    await cdp.waitFor(`document.querySelector('[data-testid="system-os_netdev"]')?.textContent.includes(${JSON.stringify(`interface_B${readyAt}`)}) === true`, "the newest network rows after the late response")
    assert.equal(await cdp.evaluate(`new URL(location.href).searchParams.get("at")`), String(AT))
    assert.equal(late.response.writableEnded, true)
    // Every view of a container recording keeps the container rail: the recorded
    // environment travels with the timeline request, not only with the Host batch.
    await cdp.evaluate(`([...document.querySelectorAll(".source-tabs button")].find((button) => button.textContent === "Events")).click()`)
    await cdp.waitFor(`new URL(location.href).searchParams.get("view") === "events" && document.querySelectorAll('.timeline-lane-name').length >= 5`, "the Events rail of the container recording", 15_000)
    assert.deepEqual(await cdp.evaluate(`[...document.querySelectorAll('.timeline-lane-name')].map((node) => node.textContent)`), ["Health", "CPU", "CPU PSI", "Memory", "I/O PSI"])
    assert.deepEqual(page.errors, [])
    assert.deepEqual(page.external, [])
    process.stdout.write(`${JSON.stringify({ hostRequestFrames: { failed, failedPending, pending, ready }, lateCgroupDelivered: true }, null, 2)}\n`)
  } finally {
    failedHost?.destroy()
    heldLanes?.destroy()
    heldAfterMemory?.response.destroy()
    initialHost?.destroy()
    socket?.close()
    await stopBrowser(browser)
    await new Promise((resolve) => server.close(resolve))
    await removeBrowserProfile(profile)
  }
})

test("production health keeps staggered components on one stored evaluation", { timeout: 60_000 }, async () => {
  const html = gunzipSync(await readFile(ARTIFACT))
  const authState = { valid: true }
  const page = { errors: [], external: [], responses: [] }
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
      if (url.searchParams.has("section")) return ndjson(response, [])
      return ndjson(response, healthContractTimeline(Number(url.searchParams.get("from") ?? HOUR)))
    }
    if (url.pathname === `/api/segments/${SEGMENT}/snapshot`) {
      const sections = url.searchParams.getAll("section")
      return ndjson(response, sections.includes("instance_metadata")
        ? healthMetadataRecords(Number(url.searchParams.get("at") ?? AT))
        : productionSystemSnapshotRecords())
    }
    response.writeHead(404)
    response.end()
  })
  await new Promise((resolve, reject) => {
    server.once("error", reject)
    server.listen(0, "127.0.0.1", resolve)
  })
  const address = server.address()
  if (address === null || typeof address === "string") throw new Error("health contract server has no TCP address")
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
    await cdp.send("Emulation.setDeviceMetricsOverride", { deviceScaleFactor: 1, height: 768, mobile: false, width: 1024 })
    await cdp.send("Network.setCookie", { name: "kronika_session", url: origin, value: SESSION_COOKIE.slice(SESSION_COOKIE.indexOf("=") + 1) })

    const readAt = async (hour, fragments) => {
      const evaluation = hour + 1_800_000_000
      await cdp.send("Page.navigate", { url: `${origin}/?at=${evaluation}&view=host.overview` })
      await cdp.waitFor(`document.querySelector('[data-primary] [data-testid="lane-reading"]') !== null`, "the health contract reading", 15_000)
      await cdp.evaluate(`document.querySelector('[data-testid="charts-toggle"]').click()`)
      await cdp.waitFor(`document.querySelector('.timeline-inspector .chart-current') !== null`, "the health component reading", 15_000)
      await cdp.waitFor(`(() => {
        const text = document.querySelector('.timeline-inspector .chart-current')?.textContent ?? ''
        return ${JSON.stringify(fragments)}.every((fragment) => text.includes(fragment))
      })()`, "the expected health component values", 15_000)
      return cdp.evaluate(`document.querySelector('.timeline-inspector .chart-current').textContent`)
    }

    const fresh = await readAt(HOUR, ["Overall 70%", "OS 80%", "PostgreSQL 90%"])
    assert.match(fresh, /Overall[^\d]*70%/)
    assert.match(fresh, /OS[^\d]*80%/)
    assert.match(fresh, /PostgreSQL[^\d]*90%/)

    const staleHour = HOUR + HOUR_US
    const stale = await readAt(staleHour, ["OS 80%"])
    assert.match(stale, /OS[^\d]*80%/)
    assert.doesNotMatch(stale, /Overall|PostgreSQL|90%/)
    const disabledHour = HOUR + 2 * HOUR_US
    const disabled = await readAt(disabledHour, ["Overall 84%", "OS 84%"])
    assert.match(disabled, /Overall[^\d]*84%/)
    assert.match(disabled, /OS[^\d]*84%/)
    assert.doesNotMatch(disabled, /PostgreSQL/)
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

test("production System projections show exact CPU memory and device readings", { timeout: 60_000 }, async () => {
  const html = gunzipSync(await readFile(ARTIFACT))
  const authState = { valid: true }
  const requests = []
  const page = { errors: [], external: [], responses: [] }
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
    if (url.pathname === "/api/hour") {
      const section = url.searchParams.get("section")
      return ndjson(response, section === null ? productionSystemTimeline() : productionSystemHistoryRecords(url))
    }
    if (url.pathname === `/api/segments/${SEGMENT}/snapshot`) return ndjson(response, productionSystemSnapshotRecords())
    response.writeHead(404)
    response.end()
  })
  await new Promise((resolve, reject) => {
    server.once("error", reject)
    server.listen(0, "127.0.0.1", resolve)
  })
  const address = server.address()
  if (address === null || typeof address === "string") throw new Error("System contract server has no TCP address")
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
    await cdp.send("Emulation.setDeviceMetricsOverride", { deviceScaleFactor: 1, height: 900, mobile: false, width: 1280 })
    await cdp.send("Network.setCookie", { name: "kronika_session", url: origin, value: SESSION_COOKIE.slice(SESSION_COOKIE.indexOf("=") + 1) })
    await cdp.send("Page.navigate", { url: `${origin}/?at=${AT}&view=host.overview` })
    await cdp.waitFor(`document.querySelector('[data-testid="use-table"]') !== null`, "the host ledger", 15_000)
    await cdp.waitFor(`document.querySelector('[data-testid="use-toggle-cpu"]') !== null`, "the cpu ledger row", 15_000)
    await cdp.evaluate(`(() => { const toggle = document.querySelector('[data-testid="use-toggle-cpu"]'); if (toggle && toggle.getAttribute("aria-expanded") !== "true") toggle.click() })()`)
    await cdp.waitFor(`document.querySelector('[data-testid="system-metric-cpu_used_cores"]') !== null`, "the CPU chip", 15_000)

    await cdp.waitFor(`document.querySelector('[data-testid="use-toggle-cpu"]') !== null`, "the cpu ledger row", 15_000)
    await cdp.evaluate(`(() => { const toggle = document.querySelector('[data-testid="use-toggle-cpu"]'); if (toggle && toggle.getAttribute("aria-expanded") !== "true") toggle.click() })()`)
    await cdp.evaluate(`document.querySelector('[data-testid="system-metric-cpu_used_cores"]').click()`)
    await cdp.waitFor(`document.querySelector('[data-testid="system-cpu-composition"] .u-over') !== null`, "the CPU contract chart")
    await waitForRequests(() => requests.some(({ path, query }) => path === "/api/hour" && new URLSearchParams(query).get("section") === "os_cpu"))
    await cdp.evaluate(`document.querySelector('[data-testid="system-cpu-composition-all"]').click()`)
    await cdp.waitFor(`document.querySelector('[data-testid="system-cpu-composition-all"]')?.getAttribute("aria-pressed") === "true"`, "the whole CPU contract composition")
    await delay(100)
    await hoverContractChart(cdp, "system-cpu-composition")
    const cpu = await cdp.evaluate(`document.querySelector('[data-testid="system-cpu-composition"] .chart-tooltip').textContent`)
    for (const expected of [
      /CPU used, cores[^\d]*0\.9/, /CPU cores[^\d]*2/, /User CPU[^\d]*25%/,
      /System CPU[^\d]*10%/, /I\/O wait[^\d]*5%/, /Steal[^\d]*5%/,
    ]) assert.match(cpu, expected)

    await cdp.waitFor(`document.querySelector('[data-testid="use-toggle-memory"]') !== null`, "the memory ledger row", 15_000)
    await cdp.evaluate(`(() => { const toggle = document.querySelector('[data-testid="use-toggle-memory"]'); if (toggle && toggle.getAttribute("aria-expanded") !== "true") toggle.click() })()`)
    await cdp.waitFor(`document.querySelector('[data-testid="system-metric-mem_available"]') !== null`, "the memory chip", 15_000)
    await cdp.waitFor(`document.querySelector('[data-testid="use-toggle-memory"]') !== null`, "the memory ledger row", 15_000)
    await cdp.evaluate(`(() => { const toggle = document.querySelector('[data-testid="use-toggle-memory"]'); if (toggle && toggle.getAttribute("aria-expanded") !== "true") toggle.click() })()`)
    await cdp.evaluate(`document.querySelector('[data-testid="system-metric-mem_available"]').click()`)
    await cdp.waitFor(`document.querySelector('[data-testid="system-memory-composition"] .u-over') !== null`, "the memory contract chart")
    await waitForRequests(() => requests.some(({ path, query }) => path === "/api/hour" && new URLSearchParams(query).get("section") === "os_meminfo"))
    await cdp.evaluate(`document.querySelector('[data-testid="system-memory-composition-all"]').click()`)
    await cdp.waitFor(`document.querySelector('[data-testid="system-memory-composition-all"]')?.getAttribute("aria-pressed") === "true"`, "the whole memory contract composition")
    await delay(100)
    await hoverContractChart(cdp, "system-memory-composition")
    const memoryTooltip = await cdp.evaluate(`document.querySelector('[data-testid="system-memory-composition"] .chart-tooltip').textContent`)
    for (const expected of [
      /MemTotal[^\d]*1 MiB/, /AnonPages[^\d]*256 KiB/, /Page cache[^\d]*192 KiB/,
      /Reclaimable slab[^\d]*64 KiB/, /Unreclaimable slab[^\d]*32 KiB/, /MemFree[^\d]*128 KiB/,
      /Other memory[^\d]*352 KiB/,
    ]) assert.match(memoryTooltip, expected)

    await cdp.waitFor(`document.querySelector('[data-testid="use-toggle-disk"]') !== null`, "the disk ledger row", 15_000)
    await cdp.evaluate(`(() => { const toggle = document.querySelector('[data-testid="use-toggle-disk"]'); if (toggle && toggle.getAttribute("aria-expanded") !== "true") toggle.click() })()`)
    await cdp.waitFor(`document.querySelectorAll('[data-testid="system-os_diskstats"] .entity-row').length === 2`, "the two projected devices", 15_000)
    const devices = await cdp.evaluate(`(() => {
      const table = document.querySelector('[data-testid="system-os_diskstats"]')
      const headers = [...table.querySelectorAll('[role="columnheader"]')].map((cell) => cell.querySelector('.entity-sort span')?.textContent.trim() ?? '')
      return [...table.querySelectorAll('.entity-row')].map((row) => Object.fromEntries(
        [...row.querySelectorAll('[role="cell"]')].map((cell, index) => [headers[index], cell.textContent.trim()]),
      ))
    })()`)
    const sda = devices.find((device) => device.Device === "sda")
    const sdb = devices.find((device) => device.Device === "sdb")
    assert.equal(sda["Major:minor"], "8:0")
    assert.equal(sda["Read latency"], "5 ms")
    assert.equal(sda["Write latency"], "7 ms")
    assert.equal(sdb["Major:minor"], "8:1")
    assert.equal(sdb["Read latency"], "—")
    assert.equal(sdb["Write latency"], "—")

    await cdp.evaluate(`([...document.querySelectorAll('[data-testid="system-os_diskstats"] .entity-row')].find((row) => row.textContent.includes('sda'))).click()`)
    await cdp.waitFor(`document.querySelector('[data-testid="system-os_diskstats-detail"] dl > .detail-row') !== null`, "the device Detail facts")
    assert.equal(await cdp.evaluate(`document.querySelector('[data-testid="system-os_diskstats-detail"] .uplot-host') === null`), true)
    await cdp.evaluate(`document.querySelectorAll('.inspector-tabs button')[1].click()`)
    await cdp.waitFor(`document.querySelector('.inspector-chart-slot [data-testid="system-os_diskstats-history"]') !== null`, "the device history Chart")
    assert.equal(await cdp.evaluate(`document.querySelector('[data-testid="inspector-chart"] [data-testid="timeline-metric-select"]') === null`), true)
    assert.ok(Math.abs(await cdp.evaluate(`document.querySelector('.timeline-preview').getBoundingClientRect().height`) - 196) <= .5)
    await cdp.evaluate(`([...document.querySelectorAll('[data-testid="system-os_diskstats-history"] .system-history-selector button')].find((button) => button.textContent.includes('Read latency'))).click()`)
    await cdp.waitFor(`document.querySelector('[data-testid="system-os_diskstats-history"] .chart-current')?.textContent === "5 ms"`, "the selected read-latency value", 15_000)
    await hoverContractChart(cdp, "system-os_diskstats-history")
    const diskTooltip = await cdp.evaluate(`document.querySelector('[data-testid="system-os_diskstats-history"] .chart-tooltip').textContent`)
    assert.match(diskTooltip, /Read latency[^\d]*5 ms/)
    const diskHistory = requests.map(({ path, query }) => ({ path, query: new URLSearchParams(query) }))
      .find(({ path, query }) => path === "/api/hour" && query.get("section") === "os_diskstats" && query.getAll("field").includes("read_time_ms"))
    assert.notEqual(diskHistory, undefined)
    assert.equal(diskHistory.query.get("where.major"), "8")
    assert.equal(diskHistory.query.get("where.minor"), "0")
    assert.deepEqual(page.errors, [])
    assert.deepEqual(page.external, [])
  } finally {
    socket?.close()
    await stopBrowser(browser)
    await new Promise((resolve) => server.close(resolve))
    await removeBrowserProfile(profile)
  }
})
