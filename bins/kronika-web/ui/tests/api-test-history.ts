import assert from "node:assert/strict"
import test from "node:test"
import { activityWireApi, bundledApi, ndjson, START } from "./api-test-helpers.ts"
import { importModule, registryPlugin } from "./import-module.mjs"

test("heatmaps use compact automatic named labels without a label selector", async () => {
  const api = await bundledApi()
  Reflect.deleteProperty(globalThis, "__KRONIKA_REAL_HOUR__")
  const originalFetch = globalThis.fetch
  globalThis.fetch = async (input) => {
    const url = new URL(String(input), "http://kronika.invalid")
    assert.equal(url.pathname, "/api/heatmap")
    assert.deepEqual(url.searchParams.getAll("field"), ["total_exec_time"])
    assert.equal(url.searchParams.has("label"), false)
    return ndjson([
      {
        record: "heatmap", class: "cumulative", summary: "sum", entity_count: "1", others_count: "0",
        labels: ["datname", "usename"],
        intervals: [{ start: String(START), end: String(START + 3_600_000_000 - 1) }],
      },
      {
        record: "heatmap_row", type_id: "1002002", identity: ["42", "10", "5"],
        labels: ["app", "reporter"],
        total: 10, cells: [1],
      },
      { record: "heatmap_band", band: "totals", total: 10, cells: [1] },
      { record: "heatmap_band", band: "others", total: null, cells: [null] },
    ])
  }
  try {
    const view = await api.loadHeatmap(
      START,
      "pg_stat_statements",
      ["total_exec_time"],
      1,
      25,
      new AbortController().signal,
    )
    assert.deepEqual(view.rows[0]?.labels, {
      datname: "app",
      usename: "reporter",
    })
    assert.equal(view.summary, "sum")
  } finally {
    globalThis.fetch = originalFetch
  }
})

test("heatmaps preserve summary modes and reject unknown or still-missing modes after one reload", async () => {
  const api = await bundledApi()
  Reflect.deleteProperty(globalThis, "__KRONIKA_REAL_HOUR__")
  const originalFetch = globalThis.fetch
  let summary: string | undefined = "mean"
  const cacheModes: (RequestCache | undefined)[] = []
  globalThis.fetch = async (_input, init) => {
    cacheModes.push(init?.cache)
    return ndjson([{ record: "heatmap", class: "gauge", summary, intervals: [] }])
  }
  const load = () => api.loadHeatmap(START, "os_process", ["rmem_kb"], 1, 25, new AbortController().signal)
  try {
    assert.equal((await load()).summary, "mean")
    summary = "max"
    assert.equal((await load()).summary, "max")
    summary = "unknown"
    await assert.rejects(load(), /heatmap summary is invalid/)
    assert.deepEqual(cacheModes, ["default", "default", "default"])
    summary = undefined
    await assert.rejects(load(), /heatmap summary is invalid/)
    assert.deepEqual(cacheModes.slice(3), ["default", "reload"])
  } finally {
    globalThis.fetch = originalFetch
  }
})

test("heatmaps replace a cached legacy response once at the same URL", async () => {
  const api = await bundledApi()
  Reflect.deleteProperty(globalThis, "__KRONIKA_REAL_HOUR__")
  const originalFetch = globalThis.fetch
  const calls: { path: string; cache: RequestCache | undefined }[] = []
  globalThis.fetch = async (input, init) => {
    calls.push({ path: String(input), cache: init?.cache })
    return ndjson([
      { record: "heatmap", class: "gauge", ...(calls.length === 1 ? {} : { summary: "mean" }), intervals: [] },
      { record: "heatmap_band", band: "totals", total: calls.length === 1 ? 900 : 300, cells: [] },
    ])
  }
  try {
    const load = () => api.loadHeatmap(START, "os_process", ["rmem_kb"], 1, 25, new AbortController().signal)
    const view = await load()
    assert.equal(view.summary, "mean")
    assert.equal(view.totals.total, 300)
    assert.equal(calls.length, 2)
    assert.equal(calls[0]?.path, calls[1]?.path)
    assert.deepEqual(calls.map(({ cache }) => cache), ["default", "reload"])
    await load()
    assert.deepEqual(calls.map(({ cache }) => cache), ["default", "reload", "default"])
  } finally {
    globalThis.fetch = originalFetch
  }
})

test("related plan query text uses one bounded query-ID-only first match", async () => {
  const api = await bundledApi()
  Reflect.deleteProperty(globalThis, "__KRONIKA_REAL_HOUR__")
  const segments = [
    {
      id: "100", minTs: START - 20, maxTs: START - 1,
      sections: [{ logicalName: "pg_stat_statements", typeId: "1002001" }],
    },
    {
      id: "200", minTs: START, maxTs: START + 20,
      sections: [{ logicalName: "pg_stat_statements", typeId: "1002002" }],
    },
  ]
  const originalFetch = globalThis.fetch
  const seen: URL[] = []
  globalThis.fetch = async (input) => {
    const url = new URL(String(input), "http://kronika.invalid")
    seen.push(url)
    const columns = ["query"]
    return ndjson([
      {
        record: "layout", layout: { type_id: "1002002", logical_name: "pg_stat_statements", columns: columns.map((name) => ({ name })) },
      },
      {
        record: "row", segment_id: "200", type_id: "1002002", ordinal: "42", timestamp: String(START),
        values: ["  select current\nfrom jobs"],
      },
      {
        record: "snapshot_page", logical_name: "pg_stat_statements", eligible: "1", returned: "1",
        has_more: true, truncated: false, next_cursor: "must-not-be-read", page_size: 1,
        order_by: [], order_direction: "desc", from: null, to: String(START),
      },
    ])
  }
  try {
    const row = await api.loadRelatedStatementTextRow(segments, START, "42", new AbortController().signal)
    assert.deepEqual(row === null ? null : [row.segmentId, row.timestamp, row.values.query], [
      "200", START, "  select current\nfrom jobs",
    ])
    assert.equal(seen.length, 1)
    const url = seen[0]
    assert.equal(url?.pathname, "/api/segments/200/snapshot")
    assert.equal(url?.searchParams.get("at"), String(START))
    assert.equal(url?.searchParams.get("search"), "query_id:42")
    assert.equal(url?.searchParams.get("page_size"), "1")
    assert.equal(url?.searchParams.get("first_match"), "1")
    assert.deepEqual(url?.searchParams.getAll("field"), ["query"])
    assert.equal(url?.searchParams.has("text"), false)
    assert.equal(url?.searchParams.has("type_id"), false)
    assert.equal(url?.searchParams.has("cursor"), false)
    assert.equal(url?.searchParams.has("by"), false)
    assert.equal(url?.searchParams.get("search")?.includes("database"), false)
    assert.equal(url?.searchParams.get("search")?.includes("role"), false)
    assert.equal([...(url?.searchParams.keys() ?? [])].some((key) => key.startsWith("where.")), false)
  } finally {
    globalThis.fetch = originalFetch
  }
})

test("grouped snapshot loads merge equal-time layouts and retain physical row sources", async () => {
  const api = await bundledApi()
  Reflect.deleteProperty(globalThis, "__KRONIKA_REAL_HOUR__")
  const segments = [
    {
      id: "100", minTs: START, maxTs: START,
      sections: [{ logicalName: "pg_stat_activity", typeId: "1001001" }],
    },
    {
      id: "200", minTs: START, maxTs: START,
      sections: [{ logicalName: "pg_stat_activity", typeId: "1001004" }],
    },
  ]
  const groups = api.snapshotRequestGroups(segments, START, [{
    section: "pg_stat_activity",
    typeIds: ["1001001", "1001004"],
    fieldsByType: { "1001001": ["pid", "state"], "1001004": ["pid", "backend_type"] },
  }])
  const seen: string[] = []
  const originalFetch = globalThis.fetch
  globalThis.fetch = async (input) => {
    const url = new URL(String(input), "http://kronika.invalid")
    seen.push(`${url.pathname}:${url.searchParams.get("type_id")}`)
    const typeId = url.searchParams.get("type_id")!
    const old = typeId === "1001001"
    return ndjson([
      {
        record: "layout", rates: old ? ["state"] : ["backend_type"],
        layout: {
          type_id: typeId, logical_name: "pg_stat_activity",
          columns: (old ? ["pid", "state"] : ["pid", "backend_type"]).map((name) => ({ name })),
        },
      },
      {
        record: "row", segment_id: old ? "91" : "191", type_id: typeId, ordinal: "0",
        timestamp: String(START), values: old ? [1, "active"] : [2, "client backend"],
      },
    ])
  }
  try {
    const snapshot = await api.loadSnapshotGroups(groups, START, new AbortController().signal)
    assert.deepEqual(seen, [
      "/api/segments/100/snapshot:1001001",
      "/api/segments/200/snapshot:1001004",
    ])
    assert.deepEqual(snapshot.sections.pg_stat_activity?.map((row) => [row.segmentId, row.typeId]), [
      ["91", "1001001"],
      ["191", "1001004"],
    ])
    assert.deepEqual(snapshot.rateColumns.pg_stat_activity, ["state", "backend_type"])
  } finally {
    globalThis.fetch = originalFetch
  }
})

test("projected history retains segment provenance and exact type", async () => {
  const api = await bundledApi()
  Reflect.deleteProperty(globalThis, "__KRONIKA_REAL_HOUR__")
  const originalFetch = globalThis.fetch
  globalThis.fetch = async (input) => {
    const url = new URL(String(input), "http://kronika.invalid")
    assert.equal(url.pathname, "/api/hour")
    assert.equal(url.searchParams.get("from"), String(START))
    assert.equal(url.searchParams.get("to"), String(START + 3_600_000_000 - 1))
    assert.deepEqual(url.searchParams.getAll("field"), ["calls", "total_exec_time"])
    assert.equal(url.searchParams.get("type_id"), "1002002")
    assert.equal(url.searchParams.get("where.queryid"), "41")
    return ndjson([
      { record: "series_segment", segment: { id: "segment-a" } },
      {
        record: "layout",
        layout: {
          type_id: "1002002", logical_name: "pg_stat_statements",
          columns: [{ name: "calls" }, { name: "total_exec_time" }],
        },
      },
      { record: "row", type_id: "1002002", ordinal: "2", timestamp: String(START + 1), values: [2, 8] },
      { record: "series_segment", segment: { id: "segment-b" } },
      { record: "row", type_id: "1002002", ordinal: "3", timestamp: String(START + 2), values: [3, 12] },
    ])
  }
  try {
    const rows = await api.loadSeries(
      START + 5,
      "pg_stat_statements",
      { queryid: "41" },
      ["calls", "total_exec_time"],
      new AbortController().signal,
      "1002002",
    )
    assert.deepEqual(rows.map((row) => [row.segmentId, row.typeId]), [
      ["segment-a", "1002002"],
      ["segment-b", "1002002"],
    ])
  } finally {
    globalThis.fetch = originalFetch
  }
})

test("a read-only resource retries one response-body transport failure", async () => {
  const api = await bundledApi()
  Reflect.deleteProperty(globalThis, "__KRONIKA_REAL_HOUR__")
  const originalFetch = globalThis.fetch
  let attempts = 0
  globalThis.fetch = async () => {
    attempts += 1
    if (attempts === 1) {
      return new Response(new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(new TextEncoder().encode(`${JSON.stringify({ record: "padding", value: "x".repeat(9_000) })}\n`))
          controller.error(new TypeError("response body closed during journal rollover"))
        },
      }))
    }
    return ndjson([
      { record: "series_segment", segment: { id: "segment-a" } },
      {
        record: "layout",
        layout: {
          type_id: "1105001", logical_name: "os_loadavg", columns: [{ name: "load1" }],
        },
      },
      { record: "row", type_id: "1105001", ordinal: "0", timestamp: String(START), values: [1.5] },
    ])
  }
  try {
    const rows = await api.loadSeries(
      START,
      "os_loadavg",
      {},
      ["load1"],
      new AbortController().signal,
    )
    assert.equal(attempts, 2)
    assert.deepEqual(rows.map((row) => row.values), [{ load1: 1.5 }])
  } finally {
    globalThis.fetch = originalFetch
  }
})

test("a read-only resource does not retry a client refusal", async () => {
  const api = await bundledApi()
  Reflect.deleteProperty(globalThis, "__KRONIKA_REAL_HOUR__")
  const originalFetch = globalThis.fetch
  let attempts = 0
  globalThis.fetch = async () => {
    attempts += 1
    return new Response(null, { status: 400 })
  }
  try {
    await assert.rejects(api.loadSeries(
      START,
      "os_loadavg",
      {},
      ["load1"],
      new AbortController().signal,
    ), /HTTP 400/)
    assert.equal(attempts, 1)
  } finally {
    globalThis.fetch = originalFetch
  }
})

test("Activity history uses its exact production projection and yields numeric durations", async () => {
  const api = await activityWireApi()
  Reflect.deleteProperty(globalThis, "__KRONIKA_REAL_HOUR__")
  const selected = {
    logicalName: "pg_stat_activity", ordinal: "8", segmentId: "segment-a",
    timestamp: START + 20_000_000, typeId: "1001004",
    values: {
      pid: 4242,
      state: "active",
      query_start: String(START + 12_000_000),
      query_duration_ms: 8_000,
    },
  }
  const column = api.ACTIVITY_COLUMNS.find(({ field }) => field === "query_duration_ms")
  assert.ok(column)
  const request = api.postgresMetricHistoryRequest(selected, "pg_stat_activity", column)
  assert.deepEqual(request.fields, ["pid", "state", "query_start"])
  assert.deepEqual(request.filters, { pid: "4242" })

  const originalFetch = globalThis.fetch
  globalThis.fetch = async (input) => {
    const url = new URL(String(input), "http://kronika.invalid")
    assert.equal(url.pathname, "/api/hour")
    assert.equal(url.searchParams.get("from"), String(START))
    assert.equal(url.searchParams.get("to"), String(START + 3_600_000_000 - 1))
    assert.equal(url.searchParams.get("section"), "pg_stat_activity")
    assert.deepEqual(url.searchParams.getAll("field"), ["pid", "state", "query_start"])
    assert.deepEqual([...url.searchParams.keys()].filter((name) => name.startsWith("where.")), ["where.pid"])
    assert.equal(url.searchParams.get("where.pid"), "4242")
    assert.equal(url.searchParams.has("type_id"), false)
    return ndjson([
      { record: "series_segment", segment: { id: "segment-a" } },
      {
        record: "layout",
        layout: {
          type_id: "1001004", logical_name: "pg_stat_activity",
          columns: request.fields.map((name) => ({ name })),
        },
      },
      {
        record: "row", type_id: "1001004", ordinal: "7", timestamp: String(START + 10_000_000),
        values: [4242, "active", String(START + 5_000_000)],
      },
      {
        record: "row", type_id: "1001004", ordinal: "8", timestamp: String(START + 20_000_000),
        values: [4242, "active", String(START + 12_000_000)],
      },
    ])
  }
  try {
    const rows = await api.loadSeries(
      selected.timestamp,
      "pg_stat_activity",
      request.filters,
      request.fields,
      new AbortController().signal,
    )
    assert.deepEqual(rows.map(({ values }) => values), [
      { pid: 4242, state: "active", query_start: String(START + 5_000_000) },
      { pid: 4242, state: "active", query_start: String(START + 12_000_000) },
    ])
    assert.deepEqual(rows.map(({ values }) => Object.keys(values)), [request.fields, request.fields])
    const samples = api.postgresMetricHistorySamples(rows, selected, "pg_stat_activity", column, request)
    assert.deepEqual(samples.map(({ value }) => value), [5_000, 8_000])
    assert.equal(samples.every(({ value }) => typeof value === "number" && Number.isFinite(value)), true)
  } finally {
    globalThis.fetch = originalFetch
  }
})

test("projected history accepts a synthetic layout logical name", async () => {
  const api = await bundledApi()
  Reflect.deleteProperty(globalThis, "__KRONIKA_REAL_HOUR__")
  const originalFetch = globalThis.fetch
  globalThis.fetch = async () => ndjson([
    { record: "series_segment", segment: { id: "segment-a" } },
    {
      record: "layout",
      layout: {
        type_id: "0", logical_name: "os_process_summary",
        columns: [{ name: "processes" }, { name: "user_cores" }],
      },
    },
    { record: "row", type_id: "0", ordinal: "0", timestamp: String(START), values: [205, 3.5] },
  ])
  try {
    const rows = await api.loadSeries(
      START,
      "os_process_summary",
      {},
      ["processes", "user_cores"],
      new AbortController().signal,
    )
    assert.equal(rows[0]?.logicalName, "os_process_summary")
    assert.deepEqual(rows[0]?.values, { processes: 205, user_cores: 3.5 })
  } finally {
    globalThis.fetch = originalFetch
  }
})

test("grouped relation history sends its full identity and parses semantic rows", async () => {
  const api = await bundledApi()
  Reflect.deleteProperty(globalThis, "__KRONIKA_REAL_HOUR__")
  const originalFetch = globalThis.fetch
  globalThis.fetch = async (input) => {
    const url = new URL(String(input), "http://kronika.invalid")
    assert.equal(url.pathname, "/api/hour")
    assert.equal(url.searchParams.get("from"), String(START))
    assert.equal(url.searchParams.get("to"), String(START + 3_600_000_000 - 1))
    assert.equal(url.searchParams.get("group"), "schema")
    assert.equal(url.searchParams.get("type_id"), null)
    assert.deepEqual(url.searchParams.getAll("field"), ["dml_total", "dead_pct"])
    assert.equal(url.searchParams.get("where.datid"), "42")
    assert.equal(url.searchParams.get("where.schemaname"), "public")
    return ndjson([
      {
        record: "relation_layout", logical_name: "pg_stat_user_tables", group: "schema",
        columns: [
          { name: "dml_total", kind: "number", unit: "per_second", nullable: true },
          { name: "dead_pct", kind: "number", unit: "percent", nullable: true },
        ],
      },
      { record: "series_segment", segment: { id: "segment-a" } },
      {
        record: "relation", logical_name: "pg_stat_user_tables", group: "schema",
        key: { datid: "42", datname: "app", schemaname: "public" },
        values: { dml_total: 3.5, dead_pct: null }, sample_from: String(START - 5), sample_to: String(START), source: null,
      },
      { record: "series_segment", segment: { id: "segment-b" } },
      {
        record: "relation", logical_name: "pg_stat_user_tables", group: "schema",
        key: { datid: "42", datname: "app", schemaname: "public" },
        values: { dml_total: 7, dead_pct: 12.5 }, sample_from: String(START), sample_to: String(START + 5), source: null,
      },
    ])
  }
  try {
    const rows = await api.loadSeries(
      START,
      "pg_stat_user_tables",
      { datid: "42", schemaname: "public" },
      ["dml_total", "dead_pct"],
      new AbortController().signal,
      undefined,
      "schema",
    )
    assert.deepEqual(rows.map((row) => ({
      segmentId: row.segmentId,
      timestamp: row.timestamp,
      relation: row.relation,
      typeId: row.typeId,
      ordinal: row.ordinal,
      values: row.values,
    })), [
      {
        segmentId: "segment-a", timestamp: START, relation: { group: "schema" }, typeId: "", ordinal: "",
        values: { datid: "42", datname: "app", schemaname: "public", dml_total: 3.5, dead_pct: null },
      },
      {
        segmentId: "segment-b", timestamp: START + 5, relation: { group: "schema" }, typeId: "", ordinal: "",
        values: { datid: "42", datname: "app", schemaname: "public", dml_total: 7, dead_pct: 12.5 },
      },
    ])
  } finally {
    globalThis.fetch = originalFetch
  }
})

test("tablespace history sends only the cluster-wide OID identity", async () => {
  const api = await bundledApi()
  Reflect.deleteProperty(globalThis, "__KRONIKA_REAL_HOUR__")
  const originalFetch = globalThis.fetch
  globalThis.fetch = async (input) => {
    const url = new URL(String(input), "http://kronika.invalid")
    assert.equal(url.searchParams.get("group"), "tablespace")
    assert.equal(url.searchParams.get("where.tablespace_oid"), "16384")
    assert.equal(url.searchParams.get("where.datid"), null)
    return ndjson([
      {
        record: "relation_layout", logical_name: "pg_stat_user_indexes", group: "tablespace",
        columns: [{ name: "main_fork_bytes", kind: "number", unit: "bytes", nullable: true }],
      },
      { record: "series_segment", segment: { id: "segment-a" } },
      {
        record: "relation", logical_name: "pg_stat_user_indexes", group: "tablespace",
        key: { tablespace_oid: "16384" }, values: { main_fork_bytes: 8192 },
        sample_from: String(START - 5), sample_to: String(START), source: null,
      },
    ])
  }
  try {
    const rows = await api.loadSeries(
      START,
      "pg_stat_user_indexes",
      { tablespace_oid: "16384" },
      ["main_fork_bytes"],
      new AbortController().signal,
      undefined,
      "tablespace",
    )
    assert.deepEqual(rows[0]?.values, { tablespace_oid: "16384", main_fork_bytes: 8192 })
    assert.deepEqual(rows[0]?.relation, { group: "tablespace" })
  } finally {
    globalThis.fetch = originalFetch
  }
})

test("cgroup Inspector history filters raw identity and keeps same-group rates across segments", async () => {
  const registry = [
    { typeId: "1201003", logicalName: "os_cgroup_cpu", identity: ["cgroup_path", "cgroup_identity"], columns: ["ts", "cgroup_path", "cgroup_identity", "usage_usec", "scope"] },
    { typeId: "1201001", logicalName: "os_cgroup_cpu", identity: ["cgroup_path"], columns: ["ts", "cgroup_path", "usage_usec", "scope"] },
  ]
  const api = await importModule(
    'export { loadSeries } from "../src/api.ts"; export { entityHistoryRequest, SYSTEM_ENTITIES } from "../src/system-view.tsx"; export { signInBasic } from "../src/session.ts"',
    { plugins: [registryPlugin(registry)] },
  )
  const originalFetch = globalThis.fetch
  globalThis.fetch = async () => new Response(null, { status: 204 })
  try {
    await api.signInBasic("test", "test", new AbortController().signal)
    Reflect.deleteProperty(globalThis, "__KRONIKA_REAL_HOUR__")
    const column = api.SYSTEM_ENTITIES.find((panel) => panel.section === "os_cgroup_cpu").columns.find((item) => item.field === "cgroup_used_cores")
    for (const typeId of ["1201003", "1201001"]) {
      const selected = { typeId, logicalName: "os_cgroup_cpu", segmentId: "second", ordinal: "0", timestamp: START + 2_000_000,
        values: { cgroup_path: "/group", cgroup_identity: "directory:B", usage_usec: "2000000", scope: 4 } }
      const request = api.entityHistoryRequest(selected, column)
      assert.deepEqual(request.where, typeId === "1201003"
        ? { cgroup_path: "/group", cgroup_identity: "directory:B" } : { cgroup_path: "/group" })
      const samples = [
        { segment: "old", timestamp: START, identity: "directory:A", usage: 100 },
        { segment: "first", timestamp: START + 1_000_000, identity: "directory:B", usage: 1_000_000 },
        { segment: "second", timestamp: START + 2_000_000, identity: "directory:B", usage: 2_000_000 },
      ]
      let requests = 0
      globalThis.fetch = async (input) => {
        requests += 1
        const url = new URL(String(input), "http://kronika.invalid")
        assert.equal(url.pathname, "/api/hour")
        assert.equal(url.searchParams.get("section"), "os_cgroup_cpu")
        assert.equal(url.searchParams.get("type_id"), typeId)
        assert.deepEqual(url.searchParams.getAll("field"), request.fields)
        const identity = url.searchParams.get("where.cgroup_identity")
        assert.equal(identity, typeId === "1201003" ? "directory:B" : null)
        return ndjson([
          { record: "layout", layout: { type_id: typeId, logical_name: "os_cgroup_cpu", columns: ["cgroup_path", "cgroup_identity", "usage_usec"].map((name) => ({ name })) } },
          ...samples.filter((row) => identity === null || row.identity === identity).flatMap((row) => [
            { record: "series_segment", segment: { id: row.segment } },
            { record: "row", type_id: typeId, ordinal: "0", timestamp: String(row.timestamp),
              values: ["/group", row.identity, String(row.usage)], break_before: row.segment === "first" },
          ]),
        ])
      }
      const rows = await api.loadSeries(START, request.section, request.where, request.fields, new AbortController().signal, request.typeId)
      assert.equal(requests, 1)
      if (typeId === "1201003") {
        assert.deepEqual(rows.map((row) => row.segmentId), ["first", "second"])
        assert.equal(rows[0].breakBefore, true)
        assert.equal(rows[1].breakBefore, undefined)
        assert.deepEqual(column.points(rows).map((point) => point.value), [null, 1])
      } else {
        assert.equal(rows.length, 3, "legacy path-only history retains its pre-PR generic behavior")
        assert.equal(column.points(rows).at(-1).value, 1)
      }
    }
  } finally {
    globalThis.fetch = originalFetch
  }
})

test("all-group resource requests retain legacy-only recorded hours without an eager snapshot", async () => {
  const api = await bundledApi()
  const segment = { id: "100", minTs: START, maxTs: START, sections: [{ logicalName: "os_cgroup_cpu", typeId: "1201001" }] }
  const request = { section: "os_cgroup_v2_cpu", pageSize: 200, defaultOrder: ["usage_usec"] }
  const groups = api.snapshotRequestGroups([segment], START, [request])
  assert.equal(groups.length, 1)
  assert.deepEqual(groups[0].requests, [request])
  assert.equal(groups[0].anchor.id, "100")
})

test("simultaneous old and all-group snapshots route exact section names before aliases in either request order", async () => {
  const api = await bundledApi()
  Reflect.deleteProperty(globalThis, "__KRONIKA_REAL_HOUR__")
  const oldFetch = globalThis.fetch
  globalThis.fetch = async () => ndjson([
    { record: "layout", layout: { type_id: "1201001", logical_name: "os_cgroup_cpu", columns: [{ name: "cgroup_path" }, { name: "usage_usec" }] } },
    { record: "row", segment_id: "77", type_id: "1201001", ordinal: "0", timestamp: String(START), values: ["/selected", "1000000"] },
    { record: "layout", layout: { type_id: "1207001", logical_name: "os_cgroup_v2_cpu", columns: [{ name: "cgroup_path" }, { name: "usage_usec" }] } },
    { record: "row", segment_id: "77", type_id: "1207001", ordinal: "0", timestamp: String(START), values: ["/all/child", "2000000"] },
  ])
  try {
    for (const sections of [["os_cgroup_v2_cpu", "os_cgroup_cpu"], ["os_cgroup_cpu", "os_cgroup_v2_cpu"]]) {
      const result = await api.loadSnapshot("77", START, sections, new AbortController().signal)
      assert.deepEqual(result.sections.os_cgroup_cpu?.map((row) => [row.typeId, row.values.cgroup_path]), [["1201001", "/selected"]])
      assert.deepEqual(result.sections.os_cgroup_v2_cpu?.map((row) => [row.typeId, row.values.cgroup_path]), [["1207001", "/all/child"]])
    }
  } finally { globalThis.fetch = oldFetch }
})
