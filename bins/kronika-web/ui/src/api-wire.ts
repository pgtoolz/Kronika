import type { Cell } from "./api-model"
import { apiFetch } from "./session"
import { readNdjson } from "./wire"

export function acceptResponse<T>(promise: Promise<T>, signal: AbortSignal, apply: (value: T) => void, reject?: () => void): void {
  void promise.then((value) => { if (!signal.aborted) apply(value) }).catch(() => { if (!signal.aborted) reject?.() })
}

export function rowValues(columns: readonly string[], cells: readonly unknown[]): Readonly<Record<string, Cell>> {
  return Object.fromEntries(columns.flatMap((name, index) => name === "ts"
    ? []
    : [[name, index < cells.length ? cells[index] as Cell : null]]))
}

export interface RowLayout {
  readonly typeId: string
  readonly logicalName: string | null
  readonly columns: readonly string[]
}

export function layoutRecord(record: Record<string, unknown>): RowLayout | null {
  if (record.record !== "layout") return null
  const layout = record.layout as {
    readonly type_id: unknown
    readonly logical_name?: unknown
    readonly columns?: readonly { readonly name: unknown }[]
  }
  const typeId = requiredText(layout.type_id, "layout type_id")
  if (!Array.isArray(layout["columns"])) throw new Error(`layout ${typeId} has no columns`)
  return {
    typeId,
    logicalName: typeof layout.logical_name === "string" ? layout.logical_name : null,
    columns: layout["columns"].map((column) => requiredText(column.name, "column name")),
  }
}

export async function request(path: string, signal: AbortSignal, onBytes?: (received: number) => void, cache: RequestCache = "default"): Promise<readonly Record<string, unknown>[]> {
  for (let attempt = 0; attempt < 2; attempt += 1) {
    let response: Response
    try {
      response = await apiFetch(path, { headers: { Accept: "application/x-ndjson" }, signal, cache })
    } catch (error) {
      signal.throwIfAborted()
      if (attempt === 0 && error instanceof TypeError) continue
      throw error
    }
    if (!response.ok) {
      throw new Error(`HTTP ${response.status} for ${path}`)
    }
    try {
      return await readNdjson(response, path, signal, onBytes)
    } catch (error) {
      signal.throwIfAborted()
      if (attempt === 0 && error instanceof TypeError) continue
      throw error
    }
  }
  throw new Error(`HTTP read failed for ${path}`)
}

export function requiredText(value: unknown, name: string): string {
  if ((typeof value === "string" && value !== "") || typeof value === "number") return String(value)
  throw new Error(`${name} is invalid`)
}

export function integer(value: unknown, name: string): number {
  const parsed = typeof value === "number" ? value : typeof value === "string" ? Number(value) : Number.NaN
  if (!Number.isSafeInteger(parsed)) throw new Error(`${name} is invalid`)
  return parsed
}

export function finiteNumber(value: unknown, name: string): number {
  const parsed = typeof value === "number" ? value : typeof value === "string" ? Number(value) : Number.NaN
  if (!Number.isFinite(parsed)) throw new Error(`${name} is invalid`)
  return parsed
}

export function cellRecord(value: unknown): Readonly<Record<string, Cell>> {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return {}
  return value as Readonly<Record<string, Cell>>
}

export function floorHour(timestamp: number): number {
  return Math.floor(timestamp / 3_600_000_000) * 3_600_000_000
}
