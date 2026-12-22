import { fieldNameForLocator, type Finding } from "./api"
import type { EventEntry } from "./events-groups"

export function isDeadlockSignal(finding: Finding): boolean {
  return finding.logicalName === "pg_stat_database" && finding.kind === "known_bad" && fieldNameForLocator(finding) === "deadlocks"
}

// The counter is observed at the end of a sample interval, not at the log timestamp.
export function deadlockEntry(entries: readonly EventEntry[], database: string, previous: number, at: number): EventEntry | null {
  const matches = entries.filter(({ section, stat, label, firstTs, lastTs }) =>
    section === "pg_log_errors" && stat.kind === "pg.errors" && stat.database === database
    && firstTs > previous && lastTs <= at
    && (stat.sqlstate === "40P01" || (stat.sqlstate === null && label?.trim().toLowerCase() === "deadlock detected")))
  return matches.length === 1 ? matches[0] ?? null : null
}
