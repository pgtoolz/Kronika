import assert from "node:assert/strict"
import test from "node:test"
import { readNdjson } from "../src/wire.ts"
import { bundledApi, ndjson, START } from "./api-test-helpers.ts"

test("the NDJSON reader handles chunked UTF-8, line endings, and a final line", async () => {
  const body = '\n{"record":"row","value":"Привет"}\r\n\r\n{"record":"page"}'
  const bytes = new TextEncoder().encode(body)
  const response = chunkedResponse(bytes, Array.from({ length: bytes.length - 1 }, (_, index) => index + 1))

  assert.deepEqual(
    await readNdjson(response, "/api/example", new AbortController().signal),
    [{ record: "row", value: "Привет" }, { record: "page" }],
  )
})

test("a streamed error record rejects an otherwise successful response", async () => {
  const body = new TextEncoder().encode('{"record":"rows"}\n{"record":"error","error":"unreadable"}\n')
  await assert.rejects(
    readNdjson(chunkedResponse(body, [5, 23, 47]), "/api/example", new AbortController().signal),
    /unreadable.*\/api\/example/,
  )
})

test("an aborted NDJSON read rejects", async () => {
  const abort = new AbortController()
  const response = new Response(new ReadableStream<Uint8Array>({
    pull(controller) {
      controller.enqueue(new TextEncoder().encode('{"record":"rows"}\n'))
      abort.abort()
    },
  }))
  await assert.rejects(readNdjson(response, "/api/example", abort.signal), { name: "AbortError" })
})

function chunkedResponse(bytes: Uint8Array, cuts: readonly number[]): Response {
  const boundaries = [...new Set([0, ...cuts, bytes.length])].sort((left, right) => left - right)
  return new Response(new ReadableStream<Uint8Array>({
    start(controller) {
      for (let index = 1; index < boundaries.length; index += 1) {
        controller.enqueue(bytes.slice(boundaries[index - 1], boundaries[index]))
      }
      controller.close()
    },
  }))
}

test("event groups use one half-open request and validate the server-owned shape", async () => {
  const api = await bundledApi()
  Reflect.deleteProperty(globalThis, "__KRONIKA_REAL_HOUR__")
  const originalFetch = globalThis.fetch
  let request: URL | null = null
  const minutes = Array.from({ length: 60 }, () => 0)
  minutes[3] = 2
  globalThis.fetch = async (input) => {
    request = new URL(String(input), "http://kronika.invalid")
    return ndjson([
      { record: "events", representation: "groups", truncated: true },
      {
        record: "event_group", key: "slow:select ?", section: "pg_log_slow_queries", tier: "notable",
        label: "select ?", count: 2, firstTs: START + 180_000_000, lastTs: START + 180_000_000,
        minutes, stat: { kind: "pg.slow", maxMs: 800, totalMs: 1_200, thresholdMs: 500 },
        detail_ref: "opaque-ref", representativeTs: START + 180_000_000,
      },
    ])
  }
  try {
    const groups = await api.loadEventGroups(
      START,
      START + 300_000_001,
      ["pg_log_errors", "pg_log_slow_queries"],
      new AbortController().signal,
    )
    assert.equal(request?.pathname, "/api/events")
    assert.equal(request?.searchParams.get("from"), String(START))
    assert.equal(request?.searchParams.get("to"), String(START + 300_000_001))
    assert.equal(request?.searchParams.get("representation"), "groups")
    assert.equal(request?.searchParams.get("limit"), "5000")
    assert.deepEqual(request?.searchParams.getAll("source"), ["pg_log_errors", "pg_log_slow_queries"])
    assert.equal(groups.truncated, true)
    assert.equal(groups.rows[0]?.stat.kind, "pg.slow")
    assert.equal(groups.rows[0]?.label, "select ?")
    assert.equal(groups.rows[0]?.detailRef, "opaque-ref")
    assert.equal(groups.rows[0]?.representativeTs, START + 180_000_000)

    globalThis.fetch = async () => ndjson([
      { record: "events", representation: "groups", truncated: false },
      {
        record: "event_group", key: "pgbouncer:3:no such database: nope", section: "pgbouncer_events", tier: "routine",
        label: "no such database: nope", count: 19, firstTs: START, lastTs: START + 1, minutes,
        stat: {
          kind: "pgbouncer.events", level: 3, database: "(nodb)", username: "(nouser)",
          host: "10.0.0.7", sourceFile: "/var/log/pgbouncer.log",
        },
        detail_ref: "opaque-pgbouncer", representativeTs: START,
      },
    ])
    const [pgbouncer] = (await api.loadEventGroups(
      START,
      START + 2,
      ["pgbouncer_events"],
      new AbortController().signal,
    )).rows
    assert.equal(pgbouncer?.label, "no such database: nope")
    assert.deepEqual(pgbouncer?.stat, {
      kind: "pgbouncer.events",
      level: 3,
      database: "(nodb)",
      username: "(nouser)",
      host: "10.0.0.7",
      sourceFile: "/var/log/pgbouncer.log",
      pid: null, side: null, port: null, ageS: null,
    })

    const pgbouncerWithoutOptionalContext = {
      record: "event_group", key: "pgbouncer:3:closing because: client close request", section: "pgbouncer_events", tier: "routine",
      label: "closing because: client close request", count: 1, firstTs: START, lastTs: START, minutes,
      stat: { kind: "pgbouncer.events", level: 3 },
      detail_ref: "opaque-pgbouncer-without-context", representativeTs: START,
    }
    globalThis.fetch = async () => ndjson([
      { record: "events", representation: "groups", truncated: false },
      pgbouncerWithoutOptionalContext,
    ])
    const [withoutOptionalContext] = (await api.loadEventGroups(
      START,
      START + 1,
      ["pgbouncer_events"],
      new AbortController().signal,
    )).rows
    assert.deepEqual(withoutOptionalContext?.stat, {
      kind: "pgbouncer.events",
      level: 3,
      database: null,
      username: null,
      host: null,
      sourceFile: null,
      pid: null, side: null, port: null, ageS: null,
    })

    for (const [field, label] of [
      ["database", "database"],
      ["username", "username"],
      ["host", "host"],
      ["sourceFile", "source file"],
    ] as const) {
      globalThis.fetch = async () => ndjson([
        { record: "events", representation: "groups", truncated: false },
        { ...pgbouncerWithoutOptionalContext, stat: { kind: "pgbouncer.events", level: 3, [field]: 7 } },
      ])
      await assert.rejects(
        api.loadEventGroups(START, START + 1, ["pgbouncer_events"], new AbortController().signal),
        new RegExp(`PgBouncer ${label} is invalid`),
      )
    }

    globalThis.fetch = async () => ndjson([
      { record: "events", representation: "groups", truncated: false },
      {
        record: "event_group", key: "broken", section: "pg_log_errors", tier: "notable", label: null,
        count: 1, firstTs: START, lastTs: START, minutes, stat: { kind: "pg.errors", severity: 0, category: null, sqlstate: null, database: null, username: null },
        detail_ref: "", representativeTs: START,
      },
    ])
    await assert.rejects(
      api.loadEventGroups(START, START + 1, ["pg_log_errors"], new AbortController().signal),
      /event detail reference/,
    )
  } finally {
    globalThis.fetch = originalFetch
  }
})

test("event representative detail uses one opaque bounded request", async () => {
  const api = await bundledApi()
  Reflect.deleteProperty(globalThis, "__KRONIKA_REAL_HOUR__")
  const originalFetch = globalThis.fetch
  const requested: URL[] = []
  globalThis.fetch = async (input) => {
    requested.push(new URL(String(input), "http://kronika.invalid"))
    return ndjson([{
      record: "row_detail",
      section: "pg_log_errors",
      at: START + 180_000_000,
      fields: {
        sample: { stored_text: "exact stored sample", full_len: "19", truncated: false, sha256: null },
      },
    }])
  }
  try {
    const detail = await api.loadEventRowDetail("opaque+/= ref", new AbortController().signal)
    assert.equal(requested.length, 1)
    assert.equal(requested[0]?.pathname, "/api/row-detail")
    assert.equal(requested[0]?.searchParams.get("detail_ref"), "opaque+/= ref")
    assert.deepEqual([...requested[0]?.searchParams.keys() ?? []], ["detail_ref"])
    assert.equal(detail.section, "pg_log_errors")
    assert.equal(detail.at, START + 180_000_000)
    assert.deepEqual(detail.fields.sample, { stored_text: "exact stored sample", full_len: "19", truncated: false, sha256: null })

    let failedRequests = 0
    globalThis.fetch = async () => {
      failedRequests += 1
      throw new TypeError("detail transport failed")
    }
    await assert.rejects(
      api.loadEventRowDetail("opaque-ref", new AbortController().signal),
      /detail transport failed/,
    )
    assert.equal(failedRequests, 1)
  } finally {
    globalThis.fetch = originalFetch
  }
})
