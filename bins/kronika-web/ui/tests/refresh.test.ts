import assert from "node:assert/strict"
import { readFile } from "node:fs/promises"
import test from "node:test"

import { importFile } from "./import-module.mjs"

const { emptyHourStatusKey, isCurrentHour, latestTimelineTimestamp, REFRESH_INTERVAL_MS, refreshIsInactive, refreshedCursor, scheduleRefresh } = await importFile("../src/refresh.ts")

const HOUR = 1_800_000_000_000_000

function timeline() {
  return {
    hour: HOUR,
    availableHours: [HOUR],
    availableSections: [],
    findingGroups: [],
    findings: [{ timestamp: HOUR + 40, segmentId: "a", logicalName: "health", typeId: "0", rowOrdinal: "0", fieldOrdinal: 0, kind: "spike" as const, category: null }],
    health: [{ timestamp: HOUR + 20 }],
    lanePoints: [{ timestamp: HOUR + 30 }],
    laneContexts: [],
    lanes: {},
    points: [{ timestamp: HOUR + 25 }],
    segments: [{ id: "a", minTs: HOUR + 10, maxTs: HOUR + 50, sections: [] }],
  } as never
}

test("only the current calendar hour schedules the shared fifteen-second refresh", async () => {
  assert.equal(isCurrentHour(HOUR, HOUR + 1), true)
  assert.equal(isCurrentHour(HOUR - 3_600_000_000, HOUR + 1), false)
  const visibility = fakeVisibility(false)
  const timers = fakeTimers()
  let now = HOUR + 1
  let refreshes = 0
  const { dispose } = scheduleRefresh(HOUR, async () => { refreshes += 1 }, visibility, timers, () => now)

  assert.deepEqual(timers.pendingDelays(), [REFRESH_INTERVAL_MS])
  timers.advance(REFRESH_INTERVAL_MS)
  await tick()
  assert.equal(refreshes, 1)
  now = HOUR + 3_600_000_000
  timers.advance(REFRESH_INTERVAL_MS)
  await tick()
  assert.equal(refreshes, 1)
  assert.equal(timers.pending(), 0)
  dispose()
  assert.equal(timers.pending(), 0)

  scheduleRefresh(HOUR - 3_600_000_000, async () => { refreshes += 1 }, visibility, timers, () => HOUR + 1)
  assert.equal(timers.pending(), 0)
})

test("an empty open hour stays provisional while a completed hour is definitive", () => {
  assert.equal(emptyHourStatusKey(HOUR, HOUR + 1), "status.no_data_current")
  assert.equal(emptyHourStatusKey(HOUR - 3_600_000_000, HOUR + 1), "status.no_data_completed")
})

test("a hidden page stops polling and refreshes once when it becomes visible", async () => {
  const visibility = fakeVisibility(true)
  const timers = fakeTimers()
  let refreshes = 0
  const { dispose } = scheduleRefresh(HOUR, async () => { refreshes += 1 }, visibility, timers, () => HOUR + 1)
  assert.equal(timers.pending(), 0)

  visibility.setHidden(false)
  await tick()
  assert.equal(refreshes, 1)
  assert.deepEqual(timers.pendingDelays(), [REFRESH_INTERVAL_MS])
  visibility.setHidden(true)
  assert.equal(timers.pending(), 0)
  dispose()
  assert.equal(visibility.listeners.size, 0)
})

test("a return after the hour boundary catches up once, then stays historical", () => {
  const visibility = fakeVisibility(false)
  const timers = fakeTimers()
  let now = HOUR + 1
  let refreshes = 0
  const schedule = scheduleRefresh(HOUR, () => { refreshes += 1 }, visibility, timers, () => now)
  visibility.setHidden(true)
  now += 3_600_000_000
  timers.advance(REFRESH_INTERVAL_MS)
  assert.equal(refreshes, 0)
  visibility.setHidden(false)
  assert.equal(refreshes, 1)
  assert.equal(timers.pending(), 0)
  schedule.resume()
  visibility.setHidden(true)
  visibility.setHidden(false)
  assert.equal(refreshes, 1)
  schedule.dispose()
})

test("busy returns survive readiness changes and are consumed only after acceptance", () => {
  for (const crossHour of [false, true]) {
    const visibility = fakeVisibility(false)
    const timers = fakeTimers()
    let now = HOUR + 1
    let ready = false
    let busy = false
    let refreshes = 0
    const schedule = scheduleRefresh(HOUR, () => {
      if (!ready || busy) return false
      busy = true
      refreshes += 1
      return true
    }, visibility, timers, () => now)
    visibility.setHidden(true)
    if (crossHour) now += 3_600_000_000
    visibility.setHidden(false)
    assert.equal(visibility.listeners.size, 1)
    assert.equal(refreshes, 0)
    schedule.resume()
    assert.equal(refreshes, 0)
    ready = true
    schedule.resume()
    assert.equal(refreshes, 1)
    for (let cycle = 0; cycle < 3; cycle += 1) {
      ready = false
      schedule.resume()
      ready = true
      busy = false
      schedule.resume()
    }
    assert.equal(refreshes, 1)
    assert.equal(timers.pending(), crossHour ? 0 : 1)
    schedule.dispose()
  }
})

test("a return rejected by an active refresh waits, including while hidden again", () => {
  const visibility = fakeVisibility(false)
  const timers = fakeTimers()
  let now = HOUR + 1
  let busy = true
  let refreshes = 0
  const schedule = scheduleRefresh(HOUR, () => {
    if (busy) return false
    refreshes += 1
    return true
  }, visibility, timers, () => now)
  visibility.setHidden(true)
  now += 3_600_000_000
  visibility.setHidden(false)
  assert.equal(refreshes, 0)
  visibility.setHidden(true)
  busy = false
  schedule.resume()
  assert.equal(refreshes, 0)
  visibility.setHidden(false)
  assert.equal(refreshes, 1)
  schedule.resume()
  assert.equal(refreshes, 1)
  schedule.dispose()
})

test("hour navigation discards a pending return and historical hours never poll", () => {
  const visibility = fakeVisibility(false)
  const timers = fakeTimers()
  let refreshes = 0
  const old = scheduleRefresh(HOUR, () => false, visibility, timers, () => HOUR + 1)
  visibility.setHidden(true)
  visibility.setHidden(false)
  old.dispose()
  const history = scheduleRefresh(HOUR - 3_600_000_000, () => { refreshes += 1 }, visibility, timers, () => HOUR + 1)
  old.resume()
  history.resume()
  visibility.setHidden(true)
  visibility.setHidden(false)
  assert.equal(refreshes, 0)
  assert.equal(timers.pending(), 0)
  history.dispose()
  assert.equal(visibility.listeners.size, 0)
})

test("the latest cursor includes the newest stored source without leaving the hour", () => {
  assert.equal(latestTimelineTimestamp(timeline()), HOUR + 50)
  assert.equal(latestTimelineTimestamp({ ...timeline(), segments: [{ id: "a", minTs: HOUR, maxTs: HOUR + 4_000_000_000, sections: [] }] } as never), HOUR + 3_600_000_000 - 1)
  assert.equal(refreshedCursor(HOUR + 12, false, timeline()), HOUR + 12)
  assert.equal(refreshedCursor(HOUR + 12, true, timeline()), HOUR + 50)
})

test("a slow refresh cannot overlap, and the ticker outlives it", async () => {
  const visibility = fakeVisibility(false)
  const timers = fakeTimers()
  const first = deferred()
  let requests = 0
  const harness = refreshHarness(() => {
    requests += 1
    return first.promise
  }, visibility, timers, () => HOUR + 1)

  timers.advance(REFRESH_INTERVAL_MS)
  await tick()
  assert.equal(requests, 1)
  for (let round = 0; round < 3; round += 1) {
    timers.advance(REFRESH_INTERVAL_MS)
    await tick()
  }
  assert.equal(requests, 1)
  assert.deepEqual(timers.pendingDelays(), [REFRESH_INTERVAL_MS])
  harness.request()
  assert.equal(requests, 1)

  first.resolve()
  await tick()
  timers.advance(REFRESH_INTERVAL_MS - 1)
  assert.equal(requests, 1)
  timers.advance(1)
  await tick()
  assert.equal(requests, 2)
  harness.dispose()
})

test("a tick that does nothing, or throws, still arms the next one", async () => {
  const visibility = fakeVisibility(false)
  const timers = fakeTimers()
  let calls = 0
  const { dispose } = scheduleRefresh(HOUR, () => {
    calls += 1
    if (calls === 2) throw new Error("refresh exploded")
  }, visibility, timers, () => HOUR + 1)
  for (let round = 1; round <= 4; round += 1) {
    assert.deepEqual(timers.pendingDelays(), [REFRESH_INTERVAL_MS], `round ${round}`)
    try { timers.advance(REFRESH_INTERVAL_MS) } catch {}
    await tick()
    assert.equal(calls, round)
  }
  dispose()
  assert.equal(timers.pending(), 0)
})

test("refresh recovery measures inactivity from the latest progress", () => {
  assert.equal(typeof refreshIsInactive, "function")
  assert.equal(refreshIsInactive(0, 29_999), false)
  assert.equal(refreshIsInactive(0, 30_000), true)
  // The response has taken minutes, but bytes still arrive every fifteen seconds.
  for (let now = 45_000; now <= 180_000; now += 15_000) {
    assert.equal(refreshIsInactive(now - 15_000, now), false)
  }
  assert.equal(refreshIsInactive(180_000, 209_999), false)
  assert.equal(refreshIsInactive(180_000, 210_000), true)
})

test("refresh keeps a committed cursor stable and reloads latest exactly once when it advances", () => {
  assert.equal(refreshedCursor(HOUR + 12, false, timeline()), HOUR + 12)
  const advanced = refreshedCursor(HOUR + 12, true, timeline())
  assert.equal(advanced, HOUR + 50)
  assert.equal(refreshedCursor(advanced, true, timeline()), advanced)
  assert.equal(refreshedCursor(HOUR + 60, true, timeline()), HOUR + 60)
})

test("a failed following-latest refresh restores one committed view before the retry advances", async () => {
  const source = await readFile(new URL("../src/app.tsx", import.meta.url), "utf8")
  assert.match(source, /readonly previousCursor: number/)
  assert.match(source, /pendingRefresh\.current = \{ timeline, previousCursor: selectedCursor, previousSegments: segmentsRef\.current \}/)
  assert.match(source, /else if \(pending !== null\) \{\s*setSegments\(pending\.previousSegments\)\s*setCursor\(pending\.previousCursor\)\s*\}/)
  const failedBranch = source.match(/else if \(pending !== null\) \{([\s\S]*?)\n    \}/)?.[1] ?? ""
  assert.doesNotMatch(failedBranch, /setTimelineData|setCurrentData/)

  const a = {
    cursor: HOUR + 12,
    data: "A",
    segments: [{ id: "A" }],
    timeline: "A",
  }
  const bTimeline = {
    ...timeline(),
    segments: [{ id: "B", minTs: HOUR + 10, maxTs: HOUR + 80, sections: [] }],
  } as never
  const pending = {
    previousCursor: a.cursor,
    previousSegments: a.segments,
  }
  const next = refreshedCursor(a.cursor, true, bTimeline)
  assert.equal(next, HOUR + 80)

  const awaitingSnapshot = { ...a, cursor: next, segments: [{ id: "B" }] }
  const failed = {
    ...awaitingSnapshot,
    cursor: pending.previousCursor,
    segments: pending.previousSegments,
  }
  assert.deepEqual(failed, a)

  const retry = {
    cursor: refreshedCursor(failed.cursor, true, bTimeline),
    data: "B",
    segments: [{ id: "B" }],
    timeline: "B",
  }
  assert.deepEqual(retry, { cursor: HOUR + 80, data: "B", segments: [{ id: "B" }], timeline: "B" })
  assert.equal(refreshedCursor(a.cursor, false, bTimeline), a.cursor)
})

test("first table settlement gates slow hour products without gating Process rows", async () => {
  const [app, api, summary] = await Promise.all([
    readFile(new URL("../src/app.tsx", import.meta.url), "utf8"),
    readFile(new URL("../src/api-timeline.ts", import.meta.url), "utf8"),
    readFile(new URL("../src/process-table.tsx", import.meta.url), "utf8"),
  ])
  assert.match(api, /new URLSearchParams\(\{ part: "base" \}\)/)
  assert.doesNotMatch(api, /loadHealthMetadata|Promise\.all\(\[\.\.\.evaluations\]/)
  assert.match(app, /backgroundReadyHour !== backgroundTimeline\.hour/)
  assert.match(app, /backgroundTimeline\.segments\.length === 0/)
  assert.match(app, /backgroundTimeline === null \|\| backgroundTimeline\.hour !== hour/)
  assert.match(app, /backgroundTimelineRef\.current !== backgroundTimeline/)
  assert.match(app, /const \[snapshotReloadVersion, setSnapshotReloadVersion\] = useState\(0\)/)
  assert.match(app, /const foregroundAlreadyLoaded = refreshAwaitingSnapshot\.current/)
  assert.match(app, /if \(!foregroundAlreadyLoaded\) setSnapshotReloadVersion\(\(version\) => version \+ 1\)/)
  assert.match(app, /setBackgroundTimeline\(timeline\)\s+setSnapshotReloadVersion\(\(version\) => version \+ 1\)/)
  const foregroundSnapshotEffect = app.slice(
    app.indexOf('const [snapshotRequest, setSnapshotRequest]'),
    app.indexOf('if (backgroundTimeline === null || backgroundTimeline.segments.length === 0'),
  )
  assert.match(foregroundSnapshotEffect, /\}, \[finishRefresh, error, foregroundKey, hour, snapshotReloadVersion, snapshotTarget\]\)/)
  assert.doesNotMatch(foregroundSnapshotEffect, /\[backgroundTimeline,/)
  assert.match(app, /enabled=\{processReadyHour === hour && foregroundReadyKey\.current === foregroundKey\}/)
  assert.match(summary, /if \(!enabled \|\| \(state\.hour === hour && state\.status !== "loading"\)\) return/)
  assert.match(app, /foregroundReadyKey\.current === foregroundKey \? 250 : 0/)
  assert.match(app, /foregroundReadyKey\.current = foregroundKey\s+setBackgroundReadyHour\(hour\)\s+if \(visibleSource === "processes"\) setProcessReadyHour\(hour\)/)
  assert.match(app, /foregroundReadyKey\.current = foregroundKey\s+if \(visibleSource !== "events"\) setBackgroundReadyHour\(hour\)/)
  const failedPage = app.match(/const failed = \(reason: unknown\) => \{([\s\S]*?)\n          \}/)?.[1] ?? ""
  assert.doesNotMatch(failedPage, /setBackgroundReadyHour|setProcessReadyHour|foregroundReadyKey/)

  const processFastPath = app.match(/if \(pageCursor === undefined && \(visibleSource === "processes" \|\| activeCgroupSection !== null\)\) \{([\s\S]*?)\n          \}/)?.[1] ?? ""
  assert.ok(processFastPath.indexOf("loaded(incoming, null, ordinaryGroups.length !== 0)") >= 0)
  assert.ok(processFastPath.indexOf("loaded(incoming, null, ordinaryGroups.length !== 0)") < processFastPath.indexOf("void base.then"))
  assert.match(processFastPath, /companionPending: false/)
  assert.match(processFastPath, /mergeSnapshotData\(current\.data, companion\)/)

  assert.doesNotMatch(app, /fields: \["mem_total"\]/)
  assert.match(app, /\.\.\.\(lens === "tree" \? \[\{ section: "os_meminfo" \}\] : \[\]\)/)
})

test("the instance label waits for one settled foreground table", async () => {
  const app = await readFile(new URL("../src/app.tsx", import.meta.url), "utf8")
  const ready = app.indexOf('const refreshReady = !loading && !neighborPending && cursorState !== "loading" && densePageState !== "loading"')
  const requested = app.indexOf("instanceLabelRequest.current = controller")
  const fetch = app.indexOf('apiFetch("/api/instance-label"')
  assert.ok(ready >= 0)
  assert.ok(requested > ready)
  assert.ok(fetch > requested)
  assert.doesNotMatch(app.slice(0, ready), /apiFetch\("\/api\/instance-label"/)

  const gate = app.slice(app.lastIndexOf("useEffect(() => {", fetch), requested)
  assert.match(gate, /instanceLabelRequest\.current !== null/)
  assert.match(gate, /!refreshReady/)
  assert.match(gate, /backgroundReadyHour !== hour/)
  assert.match(gate, /foregroundReadyKey\.current !== foregroundKey/)
  assert.match(app.slice(fetch, app.indexOf("const denseMetadata", fetch)), /\}, \[backgroundReadyHour, foregroundKey, hour, refreshReady\]\)/)
})

function fakeVisibility(initial: boolean) {
  const listeners = new Set<() => void>()
  return {
    hidden: initial,
    listeners,
    addEventListener(_type: "visibilitychange", listener: () => void) { listeners.add(listener) },
    removeEventListener(_type: "visibilitychange", listener: () => void) { listeners.delete(listener) },
    setHidden(hidden: boolean) {
      this.hidden = hidden
      for (const listener of listeners) listener()
    },
  }
}

function fakeTimers() {
  let next = 0
  let now = 0
  const callbacks = new Map<number, () => void>()
  const deadlines = new Map<number, number>()
  return {
    setTimeout(callback: () => void, milliseconds: number) {
      next += 1
      callbacks.set(next, callback)
      deadlines.set(next, now + milliseconds)
      return next
    },
    clearTimeout(id: number) {
      callbacks.delete(id)
      deadlines.delete(id)
    },
    advance(milliseconds: number) {
      now += milliseconds
      for (const [id, deadline] of [...deadlines]) {
        if (deadline > now) continue
        const callback = callbacks.get(id)
        callbacks.delete(id)
        deadlines.delete(id)
        callback?.()
      }
    },
    pending() { return deadlines.size },
    pendingDelays() { return [...deadlines.values()].map((deadline) => deadline - now) },
  }
}

function refreshHarness(action: () => Promise<void>, visibility: ReturnType<typeof fakeVisibility>, timers: ReturnType<typeof fakeTimers>, now: () => number) {
  let busy = false
  let dispose = () => {}
  const render = () => {
    dispose()
    dispose = scheduleRefresh(HOUR, request, visibility, timers, now).dispose
  }
  const request = () => {
    if (busy) return
    busy = true
    void action().finally(() => { busy = false })
  }
  render()
  return { request, dispose: () => dispose() }
}

function deferred() {
  let resolve!: () => void
  const promise = new Promise<void>((done) => { resolve = done })
  return { promise, resolve }
}

async function tick() {
  for (let pending = 0; pending < 8; pending += 1) await Promise.resolve()
}
