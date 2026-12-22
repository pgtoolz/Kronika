import assert from "node:assert/strict"
import test from "node:test"
import { bundledApi, ndjson, START } from "./api-test-helpers.ts"

test("snapshot rows use each physical layout's positional columns", async () => {
  const api = await bundledApi()
  Reflect.deleteProperty(globalThis, "__KRONIKA_REAL_HOUR__")
  const originalFetch = globalThis.fetch
  globalThis.fetch = async (input) => {
    const url = new URL(String(input), "http://kronika.invalid")
    assert.equal(url.pathname, "/api/segments/77/snapshot")
    assert.deepEqual(url.searchParams.getAll("section"), ["os_loadavg"])
    return ndjson([
      {
        record: "layout",
        layout: {
          type_id: "1105001",
          logical_name: "os_loadavg",
          columns: [{ name: "ts" }, { name: "load1" }, { name: "load5" }],
        },
      },
      {
        record: "layout",
        layout: {
          type_id: "1105002",
          logical_name: "os_loadavg",
          columns: [{ name: "load5" }, { name: "load1" }],
        },
      },
      {
        record: "row", segment_id: "71", type_id: "1105001", ordinal: "4",
        timestamp: String(START + 1), values: [String(START + 1), 1, 5],
      },
      {
        record: "row", segment_id: "72", type_id: "1105002", ordinal: "8",
        timestamp: String(START + 2), values: [50, 10],
      },
    ])
  }

  try {
    const hour = await api.loadSnapshot("77", START, ["os_loadavg"], new AbortController().signal)
    assert.equal(hour.load.length, 2)
    assert.deepEqual(hour.load.map((row) => row.segmentId), ["71", "72"])
    assert.equal(hour.load[0]?.timestamp, START + 1)
    assert.deepEqual(hour.load[0]?.values, { load1: 1, load5: 5 })
    assert.deepEqual(hour.load[1]?.values, { load5: 50, load1: 10 })
  } finally {
    globalThis.fetch = originalFetch
  }
})

test("ten compatible snapshot projections share one request and keep physical columns", async () => {
  const api = await bundledApi()
  Reflect.deleteProperty(globalThis, "__KRONIKA_REAL_HOUR__")
  const requests = Array.from({ length: 10 }, (_, index) => ({
    section: `section_${index}`,
    fields: [`metric_${index}`],
  }))
  const originalFetch = globalThis.fetch
  let fetches = 0
  globalThis.fetch = async (input) => {
    fetches += 1
    const url = new URL(String(input), "http://kronika.invalid")
    assert.deepEqual(url.searchParams.getAll("section"), requests.map(({ section }) => section))
    assert.deepEqual(url.searchParams.getAll("field"), requests.map(({ fields }) => fields[0]))
    return ndjson([
      {
        record: "layout",
        layout: {
          type_id: "1", logical_name: "section_0",
          columns: [{ name: "metric_0" }],
        },
      },
      { record: "row", segment_id: "77", type_id: "1", ordinal: "0", timestamp: String(START), values: [10] },
    ])
  }

  try {
    const snapshot = await api.loadSnapshot("77", START, requests, new AbortController().signal)
    assert.equal(fetches, 1)
    assert.deepEqual(snapshot.sections.section_0?.map((row) => row.values), [{ metric_0: 10 }])
    assert.deepEqual(snapshot.sections.section_9, [])
  } finally {
    globalThis.fetch = originalFetch
  }
})

test("a compatible projection stays untyped after catalog resolution", async () => {
  const api = await bundledApi()
  assert.deepEqual(api.requestsForSegment(
    [{ section: "os_loadavg", fields: ["load1", "missing"] }],
    {
      id: "77", minTs: START, maxTs: START,
      sections: [{ logicalName: "os_loadavg", typeId: "1105001" }],
    },
  ), [{ section: "os_loadavg", fields: ["load1"] }])
})

test("an old Activity layout drops newer optional fields without losing its exact start time", async () => {
  const api = await bundledApi()
  assert.deepEqual(api.requestsForSegment(
    [{ section: "pg_stat_activity", fields: api.ACTIVITY_FIELDS }],
    {
      id: "77", minTs: START, maxTs: START,
      sections: [{ logicalName: "pg_stat_activity", typeId: "1001001" }],
    },
  ), [{
    section: "pg_stat_activity",
    fields: ["pid", "datname", "state", "query", "backend_start", "xact_start", "query_start", "state_change"],
  }])
})

test("a curated snapshot follows the registry layout and physical order", async () => {
  const api = await bundledApi()
  Reflect.deleteProperty(globalThis, "__KRONIKA_REAL_HOUR__")
  const statement = {
    section: "pg_stat_statements",
    typeIds: ["1002001", "1002002"],
    pageSize: 200,
    defaultOrder: ["total_time", "total_exec_time"],
    order: { wal_demand: ["wal_bytes"] },
    fallbackOrder: ["calls"],
    fieldsByType: {
      "1002001": ["queryid", "userid", "dbid", "query", "calls", "total_time", "wal_bytes"],
      "1002002": ["queryid", "userid", "dbid", "query", "calls", "total_exec_time", "wal_bytes"],
    },
  }
  const segment = {
    id: "77", minTs: START, maxTs: START + 10,
    sections: [
      { logicalName: "pg_stat_statements", typeId: "1002001" },
      { logicalName: "pg_stat_statements", typeId: "1002002" },
    ],
  }
  const requests = api.requestsForSegment([statement], segment)
  assert.equal(requests.length, 1)
  assert.equal(requests[0]?.typeId, undefined)
  assert.deepEqual(requests[0]?.fields, [
    "queryid", "userid", "dbid", "query", "calls", "total_time", "wal_bytes", "total_exec_time",
  ])
  assert.deepEqual(requests[0]?.defaultOrder, ["total_time", "total_exec_time"])
  assert.deepEqual(requests[0]?.order, { wal_demand: ["wal_bytes"] })
  assert.deepEqual(requests[0]?.fallbackOrder, ["calls"])

  const originalFetch = globalThis.fetch
  globalThis.fetch = async (input) => {
    const url = new URL(String(input), "http://kronika.invalid")
    assert.deepEqual(url.searchParams.getAll("section"), ["pg_stat_statements"])
    assert.deepEqual(url.searchParams.getAll("field"), [
      "queryid", "userid", "dbid", "query", "calls", "total_time", "wal_bytes", "total_exec_time",
    ])
    assert.deepEqual(url.searchParams.getAll("by"), ["wal_bytes"])
    assert.equal(url.searchParams.get("page_size"), "200")
    assert.equal(url.searchParams.has("top"), false)
    assert.equal(url.searchParams.has("type_id"), false)
    assert.equal(url.searchParams.get("cursor"), "opaque+/=")
    assert.equal(url.searchParams.get("search"), "database:app AND text:vacuum*")
    assert.equal(url.searchParams.get("text"), "160")
    assert.equal(url.searchParams.has("plan"), false)
    return ndjson([
      {
        record: "layout", rates: ["calls", "total_time"],
        layout: {
          type_id: "1002001", logical_name: "pg_stat_statements",
          columns: ["queryid", "userid", "dbid", "query", "calls", "total_time"].map((name) => ({ name })),
        },
      },
      {
        record: "layout", rates: ["calls", "total_exec_time"],
        layout: {
          type_id: "1002002", logical_name: "pg_stat_statements",
          columns: ["queryid", "userid", "dbid", "query", "calls", "wal_bytes", "total_exec_time"].map((name) => ({ name })),
        },
      },
      {
        record: "row", segment_id: "73", type_id: "1002001", ordinal: "3", timestamp: String(START),
        values: ["41", "10", "20", { stored_text: "select 1", original_length: 8 }, 2, 3],
      },
      {
        record: "row", segment_id: "74", type_id: "1002002", ordinal: "4", timestamp: String(START),
        values: ["42", "10", "20", "vacuum t", 5, "9007199254740995", 7],
      },
      {
        record: "snapshot_page", logical_name: "pg_stat_statements", eligible: "4873", excluded: "3", returned: "2",
        has_more: true, truncated: true, next_cursor: "next+/=", page_size: 200,
        order_by: ["wal_bytes", "total_time"], order_direction: "desc",
        from: String(START - 10_000_000), to: String(START),
      },
    ])
  }
  try {
    const hour = await api.loadSnapshot("77", START, requests, new AbortController().signal, {
      column: "wal_demand", descending: true,
    }, {
      cursor: "opaque+/=", search: "database:app AND text:vacuum*",
    })
    assert.equal(hour.sections.pg_stat_statements?.length, 2)
    assert.deepEqual(hour.rateColumns.pg_stat_statements, ["calls", "total_time", "total_exec_time"])
    assert.deepEqual(hour.snapshotRows, [{
      logicalName: "pg_stat_statements", eligible: 4873, excluded: 3, returned: 2,
      hasMore: true, truncated: true, nextCursor: "next+/=", pageSize: 200,
      orderBy: ["wal_bytes", "total_time"], orderDirection: "desc",
      from: START - 10_000_000, to: START,
    }])
  } finally {
    globalThis.fetch = originalFetch
  }
})

test("physical execution aliases are selected before the calls fallback", async () => {
  const api = await bundledApi()
  const statement = {
    section: "pg_stat_statements",
    pageSize: 200,
    defaultOrder: ["total_time", "total_exec_time"],
    fallbackOrder: ["calls"],
    fieldsByType: {
      "1002001": ["queryid", "calls", "total_time"],
      "1002002": ["queryid", "calls", "total_exec_time"],
    },
  }
  const v1 = api.requestsForSegment([statement], {
    id: "v1", minTs: START, maxTs: START,
    sections: [{ logicalName: "pg_stat_statements", typeId: "1002001" }],
  })
  const v2 = api.requestsForSegment([statement], {
    id: "v2", minTs: START, maxTs: START,
    sections: [{ logicalName: "pg_stat_statements", typeId: "1002002" }],
  })
  assert.deepEqual(v1[0]?.defaultOrder, ["total_time"])
  assert.deepEqual(v2[0]?.defaultOrder, ["total_exec_time"])

  const seen: URL[] = []
  const originalFetch = globalThis.fetch
  globalThis.fetch = async (input) => {
    seen.push(new URL(String(input), "http://kronika.invalid"))
    return ndjson([])
  }
  try {
    await api.loadSnapshot("v1", START, v1, new AbortController().signal)
    await api.loadSnapshot("v2", START, v2, new AbortController().signal)
    await api.loadSnapshot("v2", START, v2, new AbortController().signal, {
      column: "total_exec_time", descending: true,
    })
    await api.loadSnapshot("v2", START, v2, new AbortController().signal, {
      column: "calls", descending: false,
    })
    assert.deepEqual(seen[0]?.searchParams.getAll("by"), ["total_time"])
    assert.deepEqual(seen[1]?.searchParams.getAll("by"), ["total_exec_time"])
    assert.deepEqual(seen[2]?.searchParams.getAll("by"), ["total_exec_time"])
    assert.deepEqual(seen[3]?.searchParams.getAll("by"), ["calls"])
  } finally {
    globalThis.fetch = originalFetch
  }
})

test("derived snapshot orders survive physical layout resolution", async () => {
  const api = await bundledApi()
  const [resolved] = api.requestsForSegment([{
    section: "pg_stat_statements",
    typeIds: ["1002002"],
    fieldsByType: { "1002002": ["queryid", "calls", "total_exec_time"] },
    pageSize: 200,
    defaultOrder: ["calls"],
    order: {
      query: [],
      mean_exec_ms_per_call: ["derived.mean_exec_ms_per_call"],
    },
  }], {
    id: "v2", minTs: START, maxTs: START,
    sections: [{ logicalName: "pg_stat_statements", typeId: "1002002" }],
  })
  assert.deepEqual(resolved?.order, {
    query: [],
    mean_exec_ms_per_call: ["derived.mean_exec_ms_per_call"],
  })
  assert.ok(resolved)
  const [old] = api.requestsForSegment([{
    section: "pg_stat_statements",
    typeIds: ["1002001", "1002002"],
    fieldsByType: {
      "1002001": ["queryid", "calls", "total_time"],
      "1002002": ["queryid", "calls", "total_exec_time", "wal_bytes"],
    },
    pageSize: 200,
    defaultOrder: ["calls"],
    order: {
      mean_exec_ms_per_call: ["derived.mean_exec_ms_per_call"],
      wal_per_call: ["derived.wal_per_call"],
      plan_time_pct: ["derived.plan_time_pct"],
    },
  }], {
    id: "v1", minTs: START, maxTs: START,
    sections: [{ logicalName: "pg_stat_statements", typeId: "1002001" }],
  })
  assert.deepEqual(old?.order, {
    mean_exec_ms_per_call: ["derived.mean_exec_ms_per_call"],
    wal_per_call: [],
    plan_time_pct: [],
  })

  const seen: URL[] = []
  const originalFetch = globalThis.fetch
  globalThis.fetch = async (input) => {
    seen.push(new URL(String(input), "http://kronika.invalid"))
    return ndjson([])
  }
  try {
    await api.loadSnapshot("v2", START, [resolved], new AbortController().signal, {
      column: "mean_exec_ms_per_call", descending: true,
    })
    await api.loadSnapshot("v2", START, [resolved], new AbortController().signal, {
      column: "query", descending: true,
    })
    assert.deepEqual(seen[0]?.searchParams.getAll("by"), ["derived.mean_exec_ms_per_call"])
    assert.deepEqual(seen[1]?.searchParams.getAll("by"), ["calls"])
  } finally {
    globalThis.fetch = originalFetch
  }
})

test("fixture composite ordering uses interval deltas instead of cumulative operands", async () => {
  const api = await bundledApi()
  const row = (ordinal: string, timestamp: number, values: Readonly<Record<string, number | string>>) => ({
    segmentId: "v2", logicalName: "pg_stat_statements", typeId: "1002002", ordinal, timestamp, values: {
      queryid: ordinal, userid: 1, dbid: 1, ...values,
    },
  })
  const beforeA = row("a", START, { calls: 0, total_exec_time: 0 })
  const afterA = row("a", START + 1_000_000, { calls: 10, total_exec_time: 100 })
  const beforeB = row("b", START, { calls: 0, total_exec_time: 0 })
  const afterB = row("b", START + 1_000_000, { calls: 2, total_exec_time: 30 })
  const rows = [beforeA, afterA, beforeB, afterB]
  assert.equal(api.fixtureDerivedOrderValue(afterA, rows, "mean_exec_ms_per_call"), 10)
  assert.equal(api.fixtureDerivedOrderValue(afterB, rows, "mean_exec_ms_per_call"), 15)
})

test("snapshot pages append once in server order and deduplicate physical coordinates", async () => {
  const api = await bundledApi()
  const make = (ordinal: string, timestamp: number, typeId = "1002002") => ({
    segmentId: "77", logicalName: "pg_stat_statements", typeId, ordinal, timestamp, values: { queryid: ordinal },
  })
  const first = [make("1", START), make("2", START)]
  const next = [make("2", START), make("3", START), make("3", START + 1)]
  const appended = api.appendSnapshotRows(first, next)
  assert.deepEqual(appended.map((row) => [row.typeId, row.ordinal, row.timestamp]), [
    ["1002002", "1", START],
    ["1002002", "2", START],
    ["1002002", "3", START],
  ])
  assert.deepEqual(api.appendSnapshotRows(appended, next), appended)
  const sameCoordinateFromAnotherSegment = { ...first[0]!, segmentId: "78" }
  assert.deepEqual(
    api.appendSnapshotRows([first[0]!], [sameCoordinateFromAnotherSegment]).map((row) => row.segmentId),
    ["77", "78"],
  )
})

test("relation pages preserve same-named objects from different databases", async () => {
  const api = await bundledApi()
  const make = (datid: string, datname: string) => ({
    segmentId: "77", logicalName: "pg_stat_user_indexes", typeId: "1014003", ordinal: datid, timestamp: START,
    values: { datid, datname, schemaname: "public", relid: "42", relname: "orders", indexrelid: "43", indexrelname: "orders_pkey" },
    relation: { group: "object" },
  })
  const first = make("11", "one")
  const second = make("12", "two")
  const appended = api.appendSnapshotRows([first], [first, second])
  assert.deepEqual(appended, [first, second])
  assert.deepEqual(api.appendSnapshotRows(appended, [first, second]), appended)
})

test("paged entity context intersects search and clears independently", async () => {
  const api = await bundledApi()
  const seen: URL[] = []
  const originalFetch = globalThis.fetch
  globalThis.fetch = async (input) => {
    const url = new URL(String(input), "http://kronika.invalid")
    seen.push(url)
    return ndjson([
      { record: "layout", rates: ["calls"], layout: { type_id: "1002001", logical_name: "pg_stat_statements", columns: ["queryid", "userid", "dbid", "query", "calls"].map((name) => ({ name })) } },
      { record: "snapshot_page", logical_name: "pg_stat_statements", eligible: "0", returned: "0", has_more: false, truncated: false, next_cursor: null, page_size: 200, order_by: ["calls"], order_direction: "desc", from: null, to: null },
    ])
  }
  const request = { section: "pg_stat_statements", fields: ["queryid", "userid", "dbid", "query", "calls"], pageSize: 200, defaultOrder: ["calls"] }
  try {
    await api.loadSnapshot("77", START, [request], new AbortController().signal, undefined, {
      filters: { queryid: "9007199254740997", userid: "10", dbid: "11" },
      search: "text:vacuum*", typeId: "1002001",
    })
    await api.loadSnapshot("77", START, [request], new AbortController().signal, undefined, { search: "text:vacuum*" })
  } finally {
    globalThis.fetch = originalFetch
  }
  assert.equal(seen.length, 2)
  assert.equal(seen[0]?.searchParams.get("type_id"), "1002001")
  assert.equal(seen[0]?.searchParams.get("where.queryid"), "9007199254740997")
  assert.equal(seen[0]?.searchParams.get("where.userid"), "10")
  assert.equal(seen[0]?.searchParams.get("where.dbid"), "11")
  assert.deepEqual(seen.map((url) => url.searchParams.get("search")), ["text:vacuum*", "text:vacuum*"])
  assert.equal(seen[1]?.searchParams.has("type_id"), false)
  assert.equal([...seen[1]!.searchParams.keys()].some((key) => key.startsWith("where.")), false)
})

test("exact V1 and V2 query text requests carry only query and exact identity", async () => {
  const api = await bundledApi()
  const originalFetch = globalThis.fetch
  const seen: URL[] = []
  globalThis.fetch = async (input) => {
    const url = new URL(String(input), "http://kronika.invalid")
    seen.push(url)
    const typeId = url.searchParams.get("type_id")
    return ndjson([
      {
        record: "layout",
        layout: { type_id: typeId, logical_name: "pg_stat_statements", columns: [{ name: "query" }] },
      },
      { record: "row", segment_id: "77", type_id: typeId, ordinal: "1", timestamp: String(START), values: ["select exact"] },
    ])
  }
  try {
    for (const typeId of ["1002001", "1002002"]) {
      const hour = await api.loadSnapshot(
        "77",
        START,
        [{ section: "pg_stat_statements", fields: ["query"], typeId }],
        new AbortController().signal,
        undefined,
        { filters: { queryid: "9007199254740999", userid: "10", dbid: "20" }, typeId, fullText: true },
      )
      assert.equal(hour.sections.pg_stat_statements?.[0]?.values.query, "select exact")
    }
    for (const [index, typeId] of ["1002001", "1002002"].entries()) {
      const url = seen[index]
      assert.equal(url?.searchParams.get("type_id"), typeId)
      assert.deepEqual(url?.searchParams.getAll("field"), ["query"])
      assert.equal(url?.searchParams.has("text"), false)
      assert.equal(url?.searchParams.get("where.queryid"), "9007199254740999")
      assert.equal(url?.searchParams.get("where.userid"), "10")
      assert.equal(url?.searchParams.get("where.dbid"), "20")
      assert.equal(url?.searchParams.has("where.toplevel"), false)
    }
  } finally {
    globalThis.fetch = originalFetch
  }
})

test("an exact locator uses the generic projected snapshot contract", async () => {
  const api = await bundledApi()
  const originalFetch = globalThis.fetch
  globalThis.fetch = async (input) => {
    const url = new URL(String(input), "http://kronika.invalid")
    assert.deepEqual(url.searchParams.getAll("field"), ["queryid", "query"])
    assert.equal(url.searchParams.get("type_id"), "1002002")
    assert.equal(url.searchParams.get("row_ordinal"), "9223372036854775807")
    assert.equal(url.searchParams.get("text"), "160")
    assert.equal(url.searchParams.has("top"), false)
    assert.equal(url.searchParams.has("page_size"), false)
    assert.equal(url.searchParams.has("cursor"), false)
    assert.equal(url.searchParams.has("search"), false)
    assert.equal(url.searchParams.has("by"), false)
    return ndjson([
      {
        record: "layout",
        layout: {
          type_id: "1002002", logical_name: "pg_stat_statements",
          columns: [{ name: "queryid" }, { name: "query" }],
        },
      },
      {
        record: "row", segment_id: "77", type_id: "1002002", ordinal: "9223372036854775807",
        timestamp: String(START), values: ["9", "select located"],
      },
    ])
  }
  try {
    const hour = await api.loadSnapshot(
      "77",
      START,
      [{ section: "pg_stat_statements", typeId: "1002002", fields: ["queryid", "query"] }],
      new AbortController().signal,
      undefined,
      { rowOrdinal: "9223372036854775807" },
    )
    assert.equal(hour.sections.pg_stat_statements?.[0]?.ordinal, "9223372036854775807")
  } finally {
    globalThis.fetch = originalFetch
  }
})

test("ordinary snapshot URLs opt into latest selection while exact locators and caching stay stable", async () => {
  const api = await bundledApi()
  const originalFetch = globalThis.fetch
  const seen: { url: URL; cache: RequestCache | undefined }[] = []
  globalThis.fetch = async (input, init) => {
    seen.push({ url: new URL(String(input), "http://kronika.invalid"), cache: init?.cache })
    return ndjson([])
  }
  try {
    const signal = new AbortController().signal
    await api.loadSnapshot("77", START, ["pg_stat_activity"], signal)
    const page = { section: "os_process", pageSize: 200 }
    await api.loadSnapshot("77", START, [page], signal)
    await api.loadSnapshot("77", START, [page], signal, undefined, { cursor: "next-page" })
    await api.loadSnapshot("77", START, [{ section: "pg_stat_activity", typeId: "1001004" }], signal, undefined, { rowOrdinal: "73" })
    assert.deepEqual(seen.map(({ url }) => url.searchParams.get("selection")), ["latest", "latest", "latest", null])
    assert.deepEqual(seen.map(({ cache }) => cache), ["default", "default", "default", "default"])
    assert.equal(seen[3]?.url.searchParams.get("row_ordinal"), "73")
  } finally {
    globalThis.fetch = originalFetch
  }
})

test("snapshot neighbors retry an empty result without caching or losing exact timestamps", async () => {
  const api = await bundledApi()
  assert.equal(typeof api.loadSnapshotNeighbor, "function")
  const originalFetch = globalThis.fetch
  let calls = 0
  globalThis.fetch = async (input, init) => {
    const url = new URL(String(input), "http://kronika.invalid")
    assert.equal(url.pathname, "/api/snapshot/neighbor")
    assert.deepEqual(url.searchParams.getAll("section"), ["pg_stat_activity"])
    assert.equal(url.searchParams.get("at"), String(START))
    assert.equal(url.searchParams.get("direction"), "next")
    assert.equal(url.searchParams.get("from"), String(START))
    assert.equal(url.searchParams.get("to"), String(START + 60_000_000))
    assert.equal(init?.cache, "no-store")
    return ndjson([{ record: "snapshot_neighbor", at: ++calls === 1 ? null : String(START + 10_012_990), segment_id: calls === 1 ? null : "81" }])
  }
  try {
    const load = () => api.loadSnapshotNeighbor(["pg_stat_activity"], START, "next", new AbortController().signal, { from: START, to: START + 60_000_000 })
    assert.equal(await load(), null)
    assert.deepEqual(await load(), { at: START + 10_012_990, segmentId: "81" })
    assert.equal(calls, 2)
  } finally { globalThis.fetch = originalFetch }
})

test("snapshot neighbors reject mismatched, unsafe and out-of-direction results", async () => {
  const api = await bundledApi()
  assert.equal(typeof api.loadSnapshotNeighbor, "function")
  const originalFetch = globalThis.fetch
  try {
    for (const record of [
      { at: null, segment_id: "81" },
      { at: String(START + 2_000_000), segment_id: null },
      { at: String(START + 2_000_000), segment_id: "invalid" },
      { at: "9007199254740993", segment_id: "81" },
      { at: String(START + 1), segment_id: "81" },
      { at: String(START - 2_000_000), segment_id: "81" },
      { at: String(START + 61_000_000), segment_id: "81" },
    ]) {
      globalThis.fetch = async () => ndjson([{ record: "snapshot_neighbor", ...record }])
      await assert.rejects(api.loadSnapshotNeighbor(["pg_stat_activity"], START, "next", new AbortController().signal, { from: START, to: START + 60_000_000 }), /neighbor/)
    }
    for (const records of [[], [{ record: "other", at: null, segment_id: null }], [{ record: "snapshot_neighbor", at: null, segment_id: null }, { record: "snapshot_neighbor", at: null, segment_id: null }]]) {
      globalThis.fetch = async () => ndjson(records)
      await assert.rejects(api.loadSnapshotNeighbor(["pg_stat_activity"], START, "next", new AbortController().signal), /neighbor/)
    }
  } finally { globalThis.fetch = originalFetch }
})
