import { importModule, registryPlugin } from "./import-module.mjs"

export const START = 1_800_000_000_000_000
export const TEST_REGISTRY = [
  {
    typeId: "1001001",
    logicalName: "pg_stat_activity",
    columns: ["ts", "pid", "datname", "state", "query", "backend_start", "xact_start", "query_start", "state_change"],
  },
  {
    typeId: "1001004",
    logicalName: "pg_stat_activity",
    columns: ["ts", "pid", "backend_type", "state", "query_start", "xact_start"],
  },
  {
    typeId: "1105001",
    logicalName: "os_loadavg",
    columns: ["ts", "load1", "load5"],
  },
  {
    typeId: "1005001",
    logicalName: "pg_stat_database",
    columns: ["ts", "datid", "datname", "xact_commit"],
  },
  {
    typeId: "2001001",
    logicalName: "pg_log_errors",
    columns: ["ts", "message", "category"],
  },
  {
    typeId: "1002001",
    logicalName: "pg_stat_statements",
    identity: ["queryid", "userid", "dbid"],
    columns: ["ts", "queryid", "userid", "dbid", "datname", "usename", "query", "calls", "total_time", "rows"],
  },
  {
    typeId: "1002002",
    logicalName: "pg_stat_statements",
    identity: ["queryid", "userid", "dbid"],
    columns: ["ts", "queryid", "userid", "dbid", "datname", "usename", "toplevel", "query", "calls", "total_exec_time", "rows", "wal_bytes"],
  },
  {
    typeId: "1003001",
    logicalName: "pg_store_plans",
    identity: ["userid", "dbid", "queryid", "planid"],
    columns: ["ts", "userid", "dbid", "queryid", "planid", "plan", "calls", "total_time"],
  },
  {
    typeId: "1020001",
    logicalName: "pg_wal_storage",
    identity: [],
    columns: ["ts", "wal_files_bytes"],
  },
]

export async function bundledApi() {
  const api = await importModule(
    'export * from "../src/api.ts"; export { signInBasic } from "../src/session.ts"',
    { plugins: [registryPlugin(TEST_REGISTRY)] },
  )
  const originalFetch = globalThis.fetch
  globalThis.fetch = async () => new Response(null, { status: 204 })
  try {
    await api.signInBasic("test", "test", new AbortController().signal)
  } finally {
    globalThis.fetch = originalFetch
  }
  return api
}

export async function activityWireApi() {
  const api = await importModule(
    'export { loadSeries } from "../src/api.ts"; export { ACTIVITY_COLUMNS, postgresMetricHistoryRequest, postgresMetricHistorySamples } from "../src/postgres-view.tsx"; export { signInBasic } from "../src/session.ts"',
    { plugins: [registryPlugin(TEST_REGISTRY)] },
  )
  const originalFetch = globalThis.fetch
  globalThis.fetch = async () => new Response(null, { status: 204 })
  try {
    await api.signInBasic("test", "test", new AbortController().signal)
  } finally {
    globalThis.fetch = originalFetch
  }
  return api
}

export function ndjson(records: readonly unknown[]): Response {
  return new Response(`${records.map((record) => JSON.stringify(record)).join("\n")}\n`, { status: 200 })
}

export function apiFixture() {
  const point = (offset: number, value: number | null) => [String(START + offset), value, "segment-a"]
  return {
    meta: {
      captureFromUs: String(START),
      captureToUs: String(START + 2),
      segments: 1,
    },
    findings: [],
    os: {
      columns: ["ts", "ordinal", "pid", "starttime", "read_bytes"],
      snapshots: [
        {
          segment_id: "segment-a",
          ts: String(START + 1),
          type_id: "1100001",
          rows: [[String(START + 1), "4", 41, "99", 100]],
        },
        {
          segment_id: "segment-a",
          ts: String(START + 2),
          type_id: "1100001",
          rows: [[String(START + 2), "5", 41, "99", 160]],
        },
      ],
    },
    pg: {
      columns: [
        "ts", "ordinal", "pid", "leader_pid", "backend_type", "state",
        "wait_event_type", "xact_start", "query",
      ],
      snapshots: [{
        segment_id: "segment-a",
        ts: String(START + 1),
        type_id: "1001004",
        rows: [[String(START + 1), "8", 7, null, "client backend", "active", null, String(START), "select exact"]],
      }],
    },
    system: {
      cpuBusy: [point(1, 25)],
      health: [point(1, 75)],
      load1: [point(1, 1)],
      memAvailable: [point(1, 60)],
      minFsFree: [point(1, 80)],
      oom: [point(1, 0)],
      psi: {},
    },
  }
}
