import type { Cell } from "./api-model"
import { finiteNumber, integer, request, requiredText } from "./api-wire"
import type { EventEntry, EventStat, EventTier } from "./events-groups"
import { apiFetch } from "./session"
import { readNdjson } from "./wire"

export async function loadEventGroups(
  from: number,
  to: number,
  sources: readonly string[],
  signal: AbortSignal,
): Promise<{ readonly rows: readonly EventEntry[]; readonly truncated: boolean }> {
  signal.throwIfAborted()
  const query = [
    `from=${from}`,
    `to=${to}`,
    "representation=groups",
    "limit=5000",
    ...sources.map((source) => `source=${encodeURIComponent(source)}`),
  ].join("&")
  const records = await request(`/api/events?${query}`, signal)
  const [header, ...items] = records
  if (header?.record !== "events" || header["representation"] !== "groups" || typeof header["truncated"] !== "boolean") {
    throw new Error("events header is invalid")
  }
  if (items.some((record) => record.record !== "event_group")) throw new Error("events item is invalid")
  return { rows: items.map(eventGroup), truncated: header["truncated"] }
}

function eventGroup(record: Readonly<Record<string, unknown>>): EventEntry {
  const tier = record["tier"]
  if (tier !== "critical" && tier !== "notable" && tier !== "routine") throw new Error("event tier is invalid")
  const minutes = numberArray(record["minutes"], "event minutes")
  if (minutes.length !== 60) throw new Error("event minutes are invalid")
  const detailRef = record["detail_ref"]
  if (typeof detailRef !== "string" || detailRef === "") throw new Error("event detail reference is invalid")
  return {
    key: requiredText(record["key"], "event key"),
    section: requiredText(record["section"], "event section"),
    tier: tier satisfies EventTier,
    label: nullableText(record["label"], "event label"),
    count: finiteNumber(record["count"], "event count"),
    firstTs: integer(record["firstTs"], "event first timestamp"),
    lastTs: integer(record["lastTs"], "event last timestamp"),
    minutes,
    stat: eventStat(record["stat"]),
    detailRef,
    representativeTs: integer(record["representativeTs"], "event representative timestamp"),
  }
}

export interface EventRowDetail {
  readonly section: string
  readonly at: number
  readonly fields: Readonly<Record<string, Cell>>
}

export async function loadEventRowDetail(detailRef: string, signal: AbortSignal): Promise<EventRowDetail> {
  signal.throwIfAborted()
  const path = `/api/row-detail?detail_ref=${encodeURIComponent(detailRef)}`
  const response = await apiFetch(path, { headers: { Accept: "application/x-ndjson" }, signal })
  if (!response.ok) throw new Error(`HTTP ${response.status} for ${path}`)
  const records = await readNdjson(response, path, signal)
  const [record] = records
  if (records.length !== 1 || record?.record !== "row_detail") throw new Error("event row detail is invalid")
  const fields = strictRecord(record["fields"], "event row detail fields")
  if (!Object.values(fields).every(validCell)) throw new Error("event row detail field is invalid")
  return {
    section: requiredText(record["section"], "event row detail section"),
    at: integer(record["at"], "event row detail timestamp"),
    fields: fields as Readonly<Record<string, Cell>>,
  }
}

function eventStat(value: unknown): EventStat {
  const stat = strictRecord(value, "event stat")
  const kind = stat["kind"]
  if (kind === "pg.errors") return {
    kind,
    severity: finiteNumber(stat["severity"], "error severity"),
    category: nullableNumber(stat["category"], "error category"),
    sqlstate: nullableText(stat["sqlstate"], "error SQLSTATE"),
    database: nullableText(stat["database"], "error database"),
    username: nullableText(stat["username"], "error username"),
  }
  if (kind === "pg.slow") return {
    kind,
    maxMs: finiteNumber(stat["maxMs"], "slow maximum"),
    totalMs: finiteNumber(stat["totalMs"], "slow total"),
    thresholdMs: nullableNumber(stat["thresholdMs"], "slow threshold"),
  }
  if (kind === "pg.autovacuum") return {
    kind,
    analyze: requiredBoolean(stat["analyze"], "autovacuum analyze"),
    runs: integer(stat["runs"], "autovacuum runs"),
    totalMs: nullableNumber(stat["totalMs"], "autovacuum total"),
    tuplesRemoved: nullableNumber(stat["tuplesRemoved"], "autovacuum removed tuples"),
    tuplesDead: nullableNumber(stat["tuplesDead"], "autovacuum dead tuples"),
  }
  if (kind === "pg.checkpoints") return {
    kind,
    completes: integer(stat["completes"], "checkpoint completes"),
    timed: integer(stat["timed"], "timed checkpoints"),
    requested: integer(stat["requested"], "requested checkpoints"),
    maxSyncMs: nullableNumber(stat["maxSyncMs"], "checkpoint maximum sync"),
    buffers: nullableNumber(stat["buffers"], "checkpoint buffers"),
  }
  if (kind === "pg.checkpoint_warning") return {
    kind,
    secondsApart: nullableNumber(stat["secondsApart"], "checkpoint warning interval"),
  }
  if (kind === "pg.locks") return {
    kind,
    holders: nullableText(stat["holders"], "lock holders"),
    acquired: requiredBoolean(stat["acquired"], "lock acquired"),
    waiters: integer(stat["waiters"], "lock waiters"),
    maxMs: nullableNumber(stat["maxMs"], "lock maximum"),
    targets: textArray(stat["targets"], "lock targets"),
  }
  if (kind === "pg.lifecycle") return {
    kind,
    lifecycle: finiteNumber(stat["lifecycle"], "lifecycle kind"),
    pid: nullableNumber(stat["pid"], "lifecycle pid"),
    signal: nullableNumber(stat["signal"], "lifecycle signal"),
    mode: nullableText(stat["mode"], "lifecycle mode"),
  }
  if (kind === "pgbouncer.events") return {
    kind,
    level: finiteNumber(stat["level"], "PgBouncer level"),
    database: optionalNullableText(stat["database"], "PgBouncer database"),
    username: optionalNullableText(stat["username"], "PgBouncer username"),
    host: optionalNullableText(stat["host"], "PgBouncer host"),
    sourceFile: optionalNullableText(stat["sourceFile"], "PgBouncer source file"),
    pid: nullableNumber(stat["pid"] ?? null, "PgBouncer pid"),
    side: optionalNullableText(stat["side"], "PgBouncer side"),
    port: nullableNumber(stat["port"] ?? null, "PgBouncer port"),
    ageS: nullableNumber(stat["ageS"] ?? null, "PgBouncer age"),
  }
  throw new Error("event stat kind is invalid")
}

function strictRecord(value: unknown, name: string): Readonly<Record<string, unknown>> {
  if (value === null || typeof value !== "object" || Array.isArray(value)) throw new Error(`${name} is invalid`)
  return value as Readonly<Record<string, unknown>>
}

function nullableText(value: unknown, name: string): string | null {
  if (value === null) return null
  if (typeof value !== "string") throw new Error(`${name} is invalid`)
  return value
}

function optionalNullableText(value: unknown, name: string): string | null {
  return nullableText(value ?? null, name)
}

function nullableNumber(value: unknown, name: string): number | null {
  return value === null ? null : finiteNumber(value, name)
}

function requiredBoolean(value: unknown, name: string): boolean {
  if (typeof value !== "boolean") throw new Error(`${name} is invalid`)
  return value
}

function numberArray(value: unknown, name: string): readonly number[] {
  if (!Array.isArray(value)) throw new Error(`${name} is invalid`)
  return value.map((item) => finiteNumber(item, name))
}

function textArray(value: unknown, name: string): readonly string[] {
  if (!Array.isArray(value) || value.some((item) => typeof item !== "string")) throw new Error(`${name} is invalid`)
  return value
}

function validCell(value: unknown): value is Cell {
  if (value === null || typeof value === "boolean" || typeof value === "string") return true
  if (typeof value === "number") return Number.isFinite(value)
  if (Array.isArray(value)) return value.every((item) => typeof item === "number" && Number.isFinite(item))
  return typeof value === "object"
}
