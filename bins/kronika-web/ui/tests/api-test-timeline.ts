import assert from "node:assert/strict"
import test from "node:test"
import { apiFixture, bundledApi, ndjson, START, TEST_REGISTRY } from "./api-test-helpers.ts"
import { importModule, registryPlugin } from "./import-module.mjs"

test("the bundled review fixture answers detail reads without HTTP", async () => {
  const api = await bundledApi()
  Object.assign(globalThis, { __KRONIKA_REAL_HOUR__: apiFixture() })
  const originalFetch = globalThis.fetch
  let fetches = 0
  globalThis.fetch = async () => {
    fetches += 1
    throw new Error("the bundled fixture reached HTTP")
  }
  try {
    const timeline = await api.loadTimeline(START, new AbortController().signal)
    assert.deepEqual(
      [...new Set(timeline.lanePoints.map((point) => point.lane))].sort(),
      ["cpu_busy", "memory", "pg_oldest_xact", "pg_running", "pg_waiting"],
    )
    assert.equal(timeline.lanePoints.find((point) => point.lane === "memory")?.value, 40)
    const series = await api.loadSeries(
      START,
      "os_process",
      { pid: "41" },
      ["read_bytes"],
      new AbortController().signal,
    )
    assert.equal(series.length, 2)
    assert.deepEqual(series[1]?.values, { read_bytes: 160 })
    const snapshot = await api.loadSnapshot(
      "segment-a",
      START + 2,
      [{ section: "pg_stat_activity", fields: ["query"], typeId: "1001004" }],
      new AbortController().signal,
      undefined,
      { filters: { pid: "7" }, typeId: "1001004", fullText: true },
    )
    assert.deepEqual(snapshot.activities[0]?.values, { query: "select exact" })
    const beforeFirstSample = await api.loadSnapshot(
      "segment-a",
      START,
      ["pg_stat_activity"],
      new AbortController().signal,
    )
    assert.equal(beforeFirstSample.activities.length, 0)
    const repeated = await api.loadSnapshot(
      "segment-a",
      START + 2,
      [
        { section: "pg_stat_activity", fields: ["pid"], typeId: "1001004" },
        { section: "pg_stat_activity", fields: ["query"], typeId: "1001004" },
      ],
      new AbortController().signal,
    )
    assert.deepEqual(repeated.activities.map((row) => row.values), [{ pid: 7 }, { query: "select exact" }])
    const boundary = apiFixture()
    const secondHour = START + 3_600_000_000
    boundary.meta.captureToUs = String(secondHour + 2)
    boundary.os.snapshots.push({
      segment_id: "segment-a",
      ts: String(secondHour + 1),
      type_id: "1100001",
      rows: [[String(secondHour + 1), "6", 42, "100", 170]],
    })
    boundary.system.cpuBusy.push([String(secondHour + 1), 35, "segment-a"])
    Object.assign(globalThis, { __KRONIKA_REAL_HOUR__: boundary })
    const selectedHour = await api.loadTimeline(secondHour, new AbortController().signal)
    assert.equal(selectedHour.hour, secondHour)
    assert.ok(selectedHour.lanes.os_process?.every((row) =>
      row.timestamp >= secondHour && row.timestamp < secondHour + 3_600_000_000))
    assert.ok(selectedHour.points.every((point) =>
      point.timestamp >= secondHour && point.timestamp < secondHour + 3_600_000_000))
    assert.equal(fetches, 0)
  } finally {
    globalThis.fetch = originalFetch
    Reflect.deleteProperty(globalThis, "__KRONIKA_REAL_HOUR__")
  }
})

test("a snapshot is keyed on the stored sample the cursor rests on", async () => {
  const api = await bundledApi()
  const line = [START + 3_000_000, START + 6_000_000, START + 9_000_000].map((timestamp, index) => ({
    segmentId: "7", logicalName: "health", typeId: "0", ordinal: String(index), timestamp, values: {},
  }))
  assert.equal(api.sampleAt(line, START + 7_500_000), START + 6_000_000, "between samples the earlier one answers")
  assert.equal(api.sampleAt(line, START + 6_000_000), START + 6_000_000, "on a sample it is itself")
  assert.equal(api.sampleAt(line, START + 1_000_000), START + 3_000_000, "before the first, the first")
  assert.equal(api.sampleAt([], START), null)
})

test("the current view replaces every prior snapshot while the hour line remains", async () => {
  const api = await bundledApi()
  const row = (logicalName: string, timestamp: number) => ({
    segmentId: "7", logicalName, typeId: "1100001", ordinal: "0", timestamp, values: { pid: 1 },
  })
  const health = row("health", START + 1)
  const timeline = api.hourOf({
    hour: START, availableHours: [START], segments: [], lanes: { health: [health] }, health: [health],
    points: [], lanePoints: [], laneContexts: [], findings: [], availableSections: ["os_process", "pg_stat_activity"],
  })
  const processView = api.viewData(timeline, {
    sections: { os_process: [row("os_process", START + 2)] }, availableSections: ["os_process"],
    points: [], lanePoints: [], laneContexts: [], findings: [],
  })
  const activityView = api.viewData(timeline, {
    sections: { pg_stat_activity: [row("pg_stat_activity", START + 3)] }, availableSections: ["pg_stat_activity"],
    points: [], lanePoints: [], laneContexts: [], findings: [],
  })
  assert.equal(processView.processes[0]?.timestamp, START + 2)
  assert.equal(activityView.processes.length, 0)
  assert.equal(activityView.activities[0]?.timestamp, START + 3)
  assert.deepEqual(activityView.health, [health])
  assert.deepEqual(activityView.availableSections, ["os_process", "pg_stat_activity"])
})

test("the timeline carries every finding without per-section index requests", async () => {
  const api = await bundledApi()
  Reflect.deleteProperty(globalThis, "__KRONIKA_REAL_HOUR__")
  const originalFetch = globalThis.fetch
  const seen: URL[] = []
  globalThis.fetch = async (input) => {
    const url = new URL(String(input), "http://kronika.invalid")
    seen.push(url)
    return ndjson([
      { record: "hour", from: String(START + 1), to: String(START + 9), available_hours: [String(START)] },
      {
        record: "finished_segment", id: "7", min_ts: String(START), max_ts: String(START + 10),
        sections: [
          { logical_name: "os_process", type_id: "1100001" },
          { logical_name: "pg_stat_activity", type_id: "1001004" },
          { logical_name: "pg_stat_statements", type_id: "1002002" },
          { logical_name: "pg_log_errors", type_id: "2001001" },
        ],
      },
      { record: "index", segment: { id: "7" }, logical_name: "health", checksum: null },
      { record: "finding", logical_name: "os_process", kind: "spike", type_id: "1100001", field_ordinal: 33, row_ordinal: "1", ts: String(START + 1) },
      { record: "finding", logical_name: "pg_stat_activity", kind: "known_bad", type_id: "1001004", field_ordinal: 0, row_ordinal: "2", ts: String(START + 2) },
      { record: "finding", logical_name: "pg_stat_statements", kind: "spike", type_id: "1002002", field_ordinal: 10, row_ordinal: "3", ts: String(START + 3) },
      { record: "finding", logical_name: "pg_log_errors", kind: "event", type_id: "2001001", field_ordinal: 0, row_ordinal: "4", ts: String(START + 4), category: 8 },
    ])
  }
  try {
    const timeline = await api.loadTimeline(
      START,
      new AbortController().signal,
      undefined,
      { from: START + 1, toExclusive: START + 10 },
    )
    assert.equal(seen.length, 1)
    assert.equal(seen[0]?.pathname, "/api/hour")
    assert.equal(seen[0]?.searchParams.get("part"), "base")
    assert.equal(seen[0]?.searchParams.get("from"), String(START + 1))
    assert.equal(seen[0]?.searchParams.get("to"), String(START + 9))
    assert.equal(timeline.hour, START)
    assert.deepEqual(timeline.findings.map((item) => [item.segmentId, item.logicalName, item.rowOrdinal]), [
      ["7", "os_process", "1"],
      ["7", "pg_stat_activity", "2"],
      ["7", "pg_stat_statements", "3"],
      ["7", "pg_log_errors", "4"],
    ])
  } finally {
    globalThis.fetch = originalFetch
  }
})

test("timeline base is lane-free and the atomic background result retains segment and null", async () => {
  const api = await bundledApi()
  Reflect.deleteProperty(globalThis, "__KRONIKA_REAL_HOUR__")
  const originalFetch = globalThis.fetch
  globalThis.fetch = async () => ndjson([
    { record: "hour", from: String(START), to: String(START + 3_600_000_000 - 1), available_hours: [String(START)] },
    {
      record: "finished_segment", id: "segment-a", min_ts: String(START), max_ts: String(START + 10),
      sections: [{ logical_name: "pg_stat_statements", type_id: "1002002" }],
    },
    { record: "index", segment: { id: "segment-a" }, logical_name: "health", checksum: null },
    { record: "point", type_id: "0", series: "overall_health", ts: String(START + 2), identity: {}, value: null },
    { record: "point", type_id: "0", series: "overall_health", ts: String(START + 2), identity: {}, value: 42 },
    { record: "point", type_id: "0", series: "overall_health", ts: String(START + 3), identity: {}, value: 42 },
    { record: "point", type_id: "0", series: "overall_health", ts: String(START + 3), identity: {}, value: null },
    { record: "lane", segment_id: "segment-a", lane: "cpu_busy", ts: String(START + 1), value: null },
  ])
  try {
    const timeline = await api.loadTimeline(START, new AbortController().signal)
    assert.deepEqual(timeline.lanePoints, [])
    const lanes = await api.loadTimelineLanes(timeline, new AbortController().signal)
    assert.deepEqual(lanes.points, [{ segmentId: "segment-a", lane: "cpu_busy", timestamp: START + 1, value: null }])
    const complete = api.withTimelineLanes(api.hourOf(timeline), lanes)
    assert.deepEqual(complete.lanePoints, lanes.points)
    assert.deepEqual(timeline.health.map((row) => row.values.overall_health), [null, null])
    assert.deepEqual(timeline.segments[0]?.sections, [{ logicalName: "pg_stat_statements", typeId: "1002002" }])
    assert.equal(api.fieldNameForLocator({ typeId: "0", fieldOrdinal: 0 }), "os_health")
    assert.equal(api.fieldNameForLocator({ typeId: "0", fieldOrdinal: 1 }), "overall_health")
    assert.equal(api.fieldNameForLocator({ typeId: "0", fieldOrdinal: 2 }), null)
  } finally {
    globalThis.fetch = originalFetch
  }
})

test("background lane metadata keeps each disk winner and exact captured graph counts", async () => {
  const api = await bundledApi()
  Reflect.deleteProperty(globalThis, "__KRONIKA_REAL_HOUR__")
  const originalFetch = globalThis.fetch
  const device = { major: 8, minor: 16, name: "sdb", scope: 0 }
  const locks = { waiting: 2, blockers: 1, prepared: true }
  globalThis.fetch = async () => ndjson([
    { record: "hour", from: String(START), to: String(START + 100) },
    { record: "finished_segment", id: "7", min_ts: String(START), max_ts: String(START + 100), sections: [] },
    { record: "lane", segment_id: "7", lane: "disk_busy", ts: String(START + 10), value: 0, device },
    { record: "lane", segment_id: "7", lane: "disk_busy", ts: String(START + 20), value: null },
    { record: "lane", segment_id: "7", lane: "pg_lock_graph", ts: String(START + 30), value: null, locks },
  ])
  try {
    const timeline = await api.loadTimeline(START, new AbortController().signal)
    const lanes = await api.loadTimelineLanes(timeline, new AbortController().signal)
    assert.deepEqual(lanes.points, [
      { segmentId: "7", lane: "disk_busy", timestamp: START + 10, value: 0, device },
      { segmentId: "7", lane: "disk_busy", timestamp: START + 20, value: null },
      { segmentId: "7", lane: "pg_lock_graph", timestamp: START + 30, value: null, locks },
    ])
  } finally {
    globalThis.fetch = originalFetch
  }
})

test("background lanes carry the exact ordered base segments and lossless active WAL pin", async () => {
  const api = await bundledApi()
  Reflect.deleteProperty(globalThis, "__KRONIKA_REAL_HOUR__")
  const originalFetch = globalThis.fetch
  const seen: URL[] = []
  globalThis.fetch = async (input) => {
    const url = new URL(String(input), "http://kronika.invalid")
    seen.push(url)
    if (url.searchParams.get("part") === "lanes") return ndjson([
      { record: "hour", from: String(START), to: String(START + 3_600_000_000 - 1) },
    ])
    return ndjson([
      { record: "hour", from: String(START), to: String(START + 3_600_000_000 - 1), available_hours: [String(START)] },
      { record: "finished_segment", id: "41", min_ts: String(START), max_ts: String(START + 1), sections: [] },
      {
        record: "active_segment", id: "42", min_ts: String(START + 2), max_ts: String(START + 3), sections: [],
        cursor: { segment_id: "42", wal_position: "18446744073709551615" },
      },
    ])
  }
  try {
    const timeline = await api.loadTimeline(START, new AbortController().signal)
    assert.equal(timeline.segments[1]?.activeWalPosition, "18446744073709551615")
    await api.loadTimelineLanes(
      timeline,
      new AbortController().signal,
      { from: START + 1, toExclusive: START + 10 },
    )
    const background = seen[1]
    assert.equal(background?.searchParams.get("segments"), "41,42")
    assert.equal(background?.searchParams.get("active"), "42,18446744073709551615")
    assert.equal(background?.searchParams.get("from"), String(START + 1))
    assert.equal(background?.searchParams.get("to"), String(START + 9))
  } finally {
    globalThis.fetch = originalFetch
  }
})

test("timeline source presence does not trust a straddling segment inventory", async () => {
  const api = await bundledApi()
  Reflect.deleteProperty(globalThis, "__KRONIKA_REAL_HOUR__")
  const originalFetch = globalThis.fetch
  globalThis.fetch = async () => ndjson([
    { record: "hour", from: String(START), to: String(START + 3_600_000_000 - 1), available_hours: [String(START)] },
    {
      record: "catalog", from: String(START), to: String(START + 3_600_000_000 - 1), demo: "synthetic",
      kronika_version: "9.9.9",
      source_families: [{ name: "postgresql", configured: false, present: true, metrics_present: false }],
    },
    {
      record: "finished_segment", id: "segment-a", min_ts: String(START - 1), max_ts: String(START + 1),
      sections: [{ logical_name: "pg_stat_database", type_id: "1005001" }],
    },
  ])
  try {
    const timeline = await api.loadTimeline(START, new AbortController().signal)
    assert.deepEqual(timeline.availableSections, ["pg_stat_database"])
    assert.equal(timeline.postgresqlConfigured, false)
    assert.equal(timeline.postgresqlPresent, false)
    assert.equal(timeline.syntheticDemo, true)
  } finally {
    globalThis.fetch = originalFetch
  }
})

test("the timeline carries the serving version and the layouts each section recorded", async () => {
  const api = await bundledApi()
  Reflect.deleteProperty(globalThis, "__KRONIKA_REAL_HOUR__")
  const originalFetch = globalThis.fetch
  const segment = (id: string, sections: readonly { logical_name: string | null; type_id: string }[]) => ({
    record: "finished_segment", id, min_ts: String(START + 1), max_ts: String(START + 2), sections,
  })
  globalThis.fetch = async () => ndjson([
    { record: "hour", from: String(START), to: String(START + 3_600_000_000 - 1), available_hours: [String(START)] },
    { record: "catalog", from: String(START), to: String(START + 3_600_000_000 - 1), demo: null, kronika_version: "9.9.9", source_families: [] },
    segment("segment-a", [{ logical_name: "pg_stat_statements", type_id: "1002001" }, { logical_name: null, type_id: "3001001" }]),
    segment("segment-b", [{ logical_name: "pg_stat_statements", type_id: "1002001" }, { logical_name: "pg_stat_statements", type_id: "1002003" }]),
  ])
  try {
    const timeline = await api.loadTimeline(START, new AbortController().signal)
    assert.equal(timeline.kronikaVersion, "9.9.9")
    assert.deepEqual(api.recordedLayouts(timeline.segments, "pg_stat_statements"), ["1002001", "1002003"])
    assert.deepEqual(api.recordedLayouts(timeline.segments, "pg_stat_database"), [])
    globalThis.fetch = async () => ndjson([
      { record: "hour", from: String(START), to: String(START + 3_600_000_000 - 1), available_hours: [String(START)] },
      { record: "catalog", from: String(START), to: String(START + 3_600_000_000 - 1), demo: null, source_families: [] },
    ])
    assert.equal("kronikaVersion" in await api.loadTimeline(START, new AbortController().signal), false, "an older server leaves the version absent")
  } finally {
    globalThis.fetch = originalFetch
  }
})

test("health rows align raw PostgreSQL points to stored nonfuture evaluations", async () => {
  const api = await bundledApi()
  const point = (segmentId: string, series: string, timestamp: number, value: number | null) => ({
    identity: {}, logicalName: "health", segmentId, series, timestamp, typeId: "0", value,
  })
  const metadata = [{ segmentId: "a", postgresqlIntervalSeconds: 1, environment: null }]
  const rows = api.healthRows([
    point("a", "postgres_health", START + 100, 72),
    point("a", "os_health", START + 101, 91),
    point("a", "os_health", START + 103, 90),
    point("a", "overall_health", START + 103, 62),
    point("a", "postgres_health", START + 106, 55),
    point("a", "os_health", START + 109, 90),
    point("a", "overall_health", START + 109, 45),
    point("a", "os_health", START + 112, 90),
    point("a", "overall_health", START + 112, null),
    point("a", "postgres_health", START + 113, 44),
    point("a", "os_health", START + 114, null),
    point("a", "overall_health", START + 114, null),
    point("b", "os_health", START + 115, 88),
    point("b", "overall_health", START + 115, 88),
    point("a", "postgres_health", START + 116, null),
    point("a", "os_health", START + 116, null),
    point("a", "overall_health", START + 116, null),
    point("a", "postgres_health", START + 120, 1),
    point("a", "os_health", START + 2_000_121, null),
    point("a", "overall_health", START + 2_000_121, null),
  ], metadata)
  assert.deepEqual(rows.map((row) => [row.segmentId, row.timestamp, row.values]), [
    ["a", START + 103, { overall_health: 62, os_health: 90, postgres_health: 72 }],
    ["a", START + 109, { overall_health: 45, os_health: 90, postgres_health: 55 }],
    ["a", START + 112, { overall_health: null, os_health: 90, postgres_health: null }],
    ["a", START + 114, { overall_health: null, os_health: null, postgres_health: 44 }],
    ["b", START + 115, { overall_health: 88, os_health: 88 }],
    ["a", START + 116, { overall_health: null, os_health: null, postgres_health: null }],
    ["a", START + 2_000_121, { overall_health: null, os_health: null, postgres_health: null }],
  ])
  assert.equal(rows.some((row) => row.timestamp === START + 101), false)
  assert.equal(Object.hasOwn(rows[4]!.values, "postgres_health"), false)
})

test("timeline reads the stored PostgreSQL freshness interval for combined health", async () => {
  const api = await bundledApi()
  Reflect.deleteProperty(globalThis, "__KRONIKA_REAL_HOUR__")
  const originalFetch = globalThis.fetch
  const seen: string[] = []
  globalThis.fetch = async (input) => {
    const url = new URL(String(input), "http://kronika.invalid")
    seen.push(`${url.pathname}?${url.searchParams}`)
    if (url.searchParams.get("part") === "lanes") return ndjson([
      { record: "hour", from: String(START), to: String(START + 3_600_000_000 - 1) },
      { record: "lane_context", segment_id: "a", postgresql_interval_seconds: "1", environment: 1 },
    ])
    return ndjson([
      { record: "hour", from: String(START), to: String(START + 3_600_000_000 - 1), available_hours: [String(START)] },
      { record: "finished_segment", id: "a", min_ts: String(START), max_ts: String(START + 2_000_001), sections: [] },
      { record: "index", segment: { id: "a" }, logical_name: "health", checksum: null },
      { record: "point", type_id: "0", series: "postgres_health", ts: String(START), identity: {}, value: 72 },
      { record: "point", type_id: "0", series: "os_health", ts: String(START + 500_000), identity: {}, value: null },
      { record: "point", type_id: "0", series: "overall_health", ts: String(START + 500_000), identity: {}, value: null },
      { record: "point", type_id: "0", series: "os_health", ts: String(START + 2_000_001), identity: {}, value: null },
      { record: "point", type_id: "0", series: "overall_health", ts: String(START + 2_000_001), identity: {}, value: null },
    ])
  }
  try {
    const timeline = await api.loadTimeline(START, new AbortController().signal)
    assert.deepEqual(timeline.health.map((row) => row.values), [
      { overall_health: null, os_health: null, postgres_health: null },
      { overall_health: null, os_health: null, postgres_health: null },
    ])
    const lanes = await api.loadTimelineLanes(timeline, new AbortController().signal)
    const complete = api.withTimelineLanes(api.hourOf(timeline), lanes)
    assert.deepEqual(complete.health.map((row) => row.values), [
      { overall_health: null, os_health: null, postgres_health: 72 },
      { overall_health: null, os_health: null, postgres_health: null },
    ])
    assert.equal(seen.length, 2)
    const base = new URL(seen[0]!, "http://kronika.invalid")
    const background = new URL(seen[1]!, "http://kronika.invalid")
    assert.equal(base.searchParams.get("part"), "base")
    assert.equal(background.searchParams.get("part"), "lanes")
    assert.equal(background.searchParams.get("segments"), "a")
    assert.equal(seen.some((request) => request.includes("/snapshot")), false)
  } finally {
    globalThis.fetch = originalFetch
  }
})

test("snapshot segment selection uses the newest overlap without jumping from blank early time", async () => {
  const api = await bundledApi()
  const segments = [
    { id: "100", minTs: 100, maxTs: 300, sections: [] },
    { id: "200", minTs: 150, maxTs: 300, sections: [] },
    { id: "300", minTs: 301, maxTs: 400, sections: [] },
  ]
  assert.equal(api.segmentBoundAt(segments, 50), null)
  assert.equal(api.segmentBoundAt(segments, 150)?.id, "200")
  assert.equal(api.segmentBoundAt(segments, 250)?.id, "200")
  assert.equal(api.segmentBoundAt(segments, 350)?.id, "300")
})

test("snapshot requests choose and group the newest compatible layout anchors", async () => {
  const api = await bundledApi()
  const segments = [
    {
      id: "100", minTs: START - 10, maxTs: START,
      sections: [
        { logicalName: "pg_stat_activity", typeId: "1001001" },
        { logicalName: "os_loadavg", typeId: "1105001" },
      ],
    },
    {
      id: "200", minTs: START - 10, maxTs: START,
      sections: [{ logicalName: "pg_stat_activity", typeId: "1001004" }],
    },
    {
      id: "300", minTs: START - 5, maxTs: START,
      sections: [
        { logicalName: "os_loadavg", typeId: "1105001" },
        { logicalName: "pg_stat_statements", typeId: "1002002" },
      ],
    },
    {
      id: "400", minTs: START + 1, maxTs: START + 10,
      sections: [{ logicalName: "pg_stat_activity", typeId: "1001001" }],
    },
  ]
  const groups = api.snapshotRequestGroups(segments, START, [
    { section: "os_loadavg", fields: ["load1"] },
    {
      section: "pg_stat_activity",
      typeIds: ["1001001", "1001004"],
      fieldsByType: { "1001001": ["pid"], "1001004": ["pid", "backend_type"] },
    },
    {
      section: "pg_stat_statements",
      typeIds: ["1002001", "1002002"],
      fieldsByType: { "1002001": ["queryid", "calls"], "1002002": ["queryid", "calls"] },
      pageSize: 20,
      defaultOrder: ["calls"],
    },
  ])
  assert.deepEqual(groups.map((group) => group.anchor.id), ["300", "100", "200"])
  assert.deepEqual(groups.map((group) => group.requests.map((request) => [
    request.section,
    request.typeId ?? null,
    request.pageSize ?? null,
  ])), [
    [["os_loadavg", null, null], ["pg_stat_statements", null, 20]],
    [["pg_stat_activity", "1001001", null]],
    [["pg_stat_activity", "1001004", null]],
  ])

  const exactOldLayout = api.snapshotRequestGroups(segments, START, [{
    section: "pg_stat_activity", typeId: "1001001", fields: ["pid"],
  }])
  assert.deepEqual(exactOldLayout.map((group) => group.anchor.id), ["100"])
})

test("the recorded environment comes from the newest lane context that states it", async () => {
  const api = await importModule(
    'export { recordedEnvironmentFromContexts } from "../src/api.ts"',
    { plugins: [registryPlugin(TEST_REGISTRY)] },
  )
  const context = (segmentId, environment) => ({ segmentId, postgresqlIntervalSeconds: null, environment })
  assert.equal(api.recordedEnvironmentFromContexts([]), null)
  assert.equal(api.recordedEnvironmentFromContexts([context("a", null)]), null)
  assert.equal(api.recordedEnvironmentFromContexts([context("a", 0)]), "machine")
  assert.equal(api.recordedEnvironmentFromContexts([context("a", 0), context("b", 1), context("c", null)]), "container")
  assert.equal(api.recordedEnvironmentFromContexts([context("a", 7)]), null)
})

test("PostgreSQL-only Health retains stored Overall without an OS component", async () => {
  const api = await bundledApi()
  const point = (series: string, timestamp: number, value: number | null) => ({ identity: {}, logicalName: "health", segmentId: "managed", series, timestamp, typeId: "0", value })
  const points = [point("postgres_health", START, 75), point("overall_health", START, 75), point("postgres_health", START + 30_000_000, null), point("overall_health", START + 30_000_000, null)]
  const rows = api.healthRows(points, [{ segmentId: "managed", postgresqlIntervalSeconds: 30, environment: null, osEnabled: false, postgresqlProcessesShared: false }])
  assert.deepEqual(rows.map((row) => row.values), [{ overall_health: 75, postgres_health: 75 }, { overall_health: null, postgres_health: null }])
})
