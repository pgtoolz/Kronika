import type { DataRow } from "./api"
import { blockParents } from "./cgroup-device"
import { buildMetricSamples } from "./chart"
import type { Translate } from "./help"
import { asNumber, humanBytes, humanHertz, measure, rawText, value, type Locale } from "./model"
import { deviceId } from "./system-rows"
import { storedNumber } from "./system-values"
import { TableRequestPlaceholder, type TableRequestPhase } from "./table-request"
import type { RecordedSeries } from "./uplot-chart"

export function CpuTopologyReference({ locale, policies, requestPhase, rows, t }: { readonly locale: Locale; readonly policies: readonly DataRow[]; readonly requestPhase: TableRequestPhase; readonly rows: readonly DataRow[]; readonly t: Translate }) {
  if (rows.length === 0 && policies.length === 0) return <TableRequestPlaceholder className="mt-2" empty={t("status.no_data")} phase={requestPhase} t={t} testId="cpu-topology-request-state" />
  const policyByCpu = new Map<number, string>()
  for (const policy of policies) {
    const id = rawText(value(policy, "policy_id")) ?? "—"
    for (const cpu of parseCpuList(rawText(value(policy, "related_cpus")))) policyByCpu.set(cpu, id)
  }
  const groups = new Map<string, DataRow[]>()
  for (const row of rows) {
    const key = [rawText(value(row, "numa_node")) ?? "—", rawText(value(row, "socket_id")) ?? "—", rawText(value(row, "core_id")) ?? "—"].join(":")
    const stored = groups.get(key) ?? []
    stored.push(row)
    groups.set(key, stored)
  }
  return <section className="panel mt-2" data-testid="cpu-topology-reference">
    <h2 className="panel-head">{t("system.entities.topology")}</h2>
    <div className="grid grid-cols-[repeat(auto-fit,minmax(220px,1fr))]">
      {[...groups.entries()].map(([key, members]) => <div className="min-w-0 border-b border-r border-line px-2 py-1.5 text-sm" key={key}>
        <strong className="block font-medium text-fg2">{t("system.topology.group", { group: key })}</strong>
        <span className="text-fg3">{t("system.topology.cpus", { cpus: members.map((row) => rawText(value(row, "cpu_id")) ?? "—").join(", ") })}</span>
        <span className="block text-fg3">{t("system.topology.policies", { policies: [...new Set(members.flatMap((row) => {
          const cpu = asNumber(value(row, "cpu_id"))
          return cpu === null ? [] : [policyByCpu.get(cpu) ?? "—"]
        }))].join(", ") })}</span>
        <span className="block overflow-hidden text-ellipsis whitespace-nowrap text-fg4">{rawText(value(members[0] ?? null, "model_name")) ?? "—"}</span>
      </div>)}
    </div>
    {policies.length > 0 && <div className="border-t border-line2" data-testid="cpufreq-policy-reference">
      {policies.map((policy) => <div className="grid min-h-[34px] grid-cols-[90px_minmax(120px,1fr)_minmax(130px,1fr)_minmax(150px,1.2fr)] items-center border-b border-line px-2 py-1.5 text-sm last:border-b-0 max-[700px]:grid-cols-2 [&>*]:pr-2" key={rawText(value(policy, "policy_id")) ?? policy.ordinal}>
        <strong className="font-medium text-fg2">{t("system.topology.policy", { policy: rawText(value(policy, "policy_id")) ?? "—" })}</strong>
        <span className="text-fg3">{rawText(value(policy, "related_cpus")) ?? "—"}</span>
        <span className="text-fg3">{rawText(value(policy, "scaling_driver")) ?? "—"}</span>
        <span className="text-fg3">{rawText(value(policy, "actual_source")) ?? t("common.unavailable")} · {humanHertz(value(policy, "cpuinfo_min_freq_hz"), locale)}–{humanHertz(value(policy, "cpuinfo_max_freq_hz"), locale)}</span>
      </div>)}
    </div>}
  </section>
}

function parseCpuList(text: string | null): readonly number[] {
  if (text === null) return []
  const cpus = new Set<number>()
  for (const token of text.split(/[\s,]+/)) {
    if (token === "") continue
    const [firstText, lastText = firstText] = token.split("-")
    const first = Number(firstText)
    const last = Number(lastText)
    if (!Number.isSafeInteger(first) || !Number.isSafeInteger(last) || first < 0 || last < first || last - first > 4096) return []
    for (let cpu = first; cpu <= last; cpu += 1) {
      cpus.add(cpu)
      if (cpus.size > 4096) return []
    }
  }
  return [...cpus]
}

export interface StorageTopologyMount {
  readonly infrastructure: boolean
  readonly mountPoint: string
}

export function storageTopologyEntries(devices: readonly DataRow[], edges: readonly DataRow[], mounts: readonly DataRow[]): readonly {
  readonly associations: readonly StorageTopologyMount[]
  readonly id: string
  readonly name: string
  readonly parents: readonly string[]
}[] {
  const names = new Map(devices.flatMap((row) => {
    const id = deviceId(row)
    return id === null ? [] : [[id, rawText(value(row, "device")) ?? id] as const]
  }))
  const mappings = new Map<string, DataRow[]>()
  const parents = blockParents(edges)
  for (const row of mounts) {
    const id = deviceId(row) ?? "—"
    const stored = mappings.get(id) ?? []
    stored.push(row)
    mappings.set(id, stored)
  }
  return [...new Set([...names.keys(), ...mappings.keys(), ...parents.keys()])].sort().map((id) => ({
    associations: (mappings.get(id) ?? []).map((row) => ({ infrastructure: ["true", "1"].includes(rawText(value(row, "is_k8s_infra")) ?? ""), mountPoint: rawText(value(row, "mount_point")) ?? "—" })),
    id,
    name: names.get(id) ?? id,
    parents: parents.get(id) ?? [],
  }))
}

export function StorageTopologyReference({ devices, edges, mounts, requestPhase, t }: { readonly devices: readonly DataRow[]; readonly edges: readonly DataRow[]; readonly mounts: readonly DataRow[]; readonly requestPhase: TableRequestPhase; readonly t: Translate }) {
  const entries = storageTopologyEntries(devices, edges, mounts)
  if (entries.length === 0) return <TableRequestPlaceholder className="mt-2" empty={t("status.no_data")} phase={requestPhase} t={t} testId="storage-topology-request-state" />
  return <section className="panel mt-2" data-testid="storage-topology-reference">
    <h2 className="panel-head">{t("host.mode.topology")}</h2>
    <p className="m-0 border-b border-line px-2 py-1.5 text-sm text-fg3">{t("system.storage.topology_scope")}</p>
    {entries.map((entry) => <div className="grid min-h-[34px] grid-cols-[minmax(110px,180px)_minmax(0,1fr)] items-start border-b border-line px-2 py-1.5 text-sm last:border-b-0 [&>*+*]:ml-2 max-[520px]:grid-cols-1 max-[520px]:[&>*+*]:ml-0 max-[520px]:[&>*+*]:mt-2" key={entry.id}>
      <strong className="font-medium tabular-nums text-fg2">{entry.name} · {entry.id}{entry.parents.length === 0 ? "" : ` → ${entry.parents.join(", ")}`}</strong>
      <span className="min-w-0 text-fg3">{entry.associations.length === 0 ? "—" : entry.associations.map((mount) => mount.infrastructure ? `${mount.mountPoint} · ${t("system.cgroups.infrastructure_mount")}` : mount.mountPoint).join(" · ")}</span>
    </div>)}
  </section>
}

// free_bytes is statvfs.f_bavail, not f_bfree.
// Chart Total and Available without deriving Used.
export function mountPairSeries(rows: readonly DataRow[], t: Translate, kind: "bytes" | "inodes" = "bytes"): readonly RecordedSeries[] {
  const totalField = kind === "bytes" ? "total_bytes" : "total_inodes"
  const availableField = kind === "bytes" ? "free_bytes" : "available_inodes"
  const total = buildMetricSamples(rows, (row) => storedNumber(row, totalField))
  const available = buildMetricSamples(rows, (row) => storedNumber(row, availableField))
  if (!available.some((point) => point.value !== null) && !total.some((point) => point.value !== null)) return []
  const format = (reading: number, place: Locale) => kind === "bytes" ? humanBytes(reading, place) : measure(reading, place)
  const availableMeta = kind === "bytes"
    ? { helpKey: "system.field.available_bytes.help", id: "available_bytes", labelKey: "system.field.available_bytes.label" }
    : { helpKey: "system.field.available_inodes.help", id: "available_inodes", labelKey: "system.field.available_inodes.label" }
  const totalKey = kind === "bytes" ? "system.field.total_bytes" : "system.field.total_inodes"
  return [
    { color: "cyan", helpKey: availableMeta.helpKey, id: availableMeta.id, label: t(availableMeta.labelKey), labelKey: availableMeta.labelKey, points: available, scale: "nonnegative", tick: format, unit: kind === "bytes" ? "B" : "count", value: format },
    { color: "gray", helpKey: `${totalKey}.help`, id: totalField, label: t(`${totalKey}.label`), labelKey: `${totalKey}.label`, points: total, scale: "nonnegative", tick: format, unit: kind === "bytes" ? "B" : "count", value: format },
  ]
}
