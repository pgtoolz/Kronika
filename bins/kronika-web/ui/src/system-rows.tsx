import { registry } from "kronika:registry"
import type { Cell, DataRow, HourData } from "./api"
import {
  blockParents,
  cgroupDeviceChain,
  cgroupDeviceKey,
  cgroupDevicePresentation,
  cgroupDevicePrimary,
  cgroupDeviceSecondary,
  type CgroupDevicePresentation,
  type CgroupMountAssociation,
} from "./cgroup-device"
import { buildMetricSamples } from "./chart"
import { cellAriaValue } from "./entity-table"
import type { Translate } from "./help"
import { asNumber, rawText, snapshot, value, type Locale } from "./model"
import type { ChartPoint } from "./series-chart"
import type { SystemEntityColumn } from "./system-catalog"
import { cumulativeRate, difference, physicalField, ratio, registryColumn, scaled, sectionRows } from "./system-values"

export function entityMetricPoints(rows: readonly DataRow[], column: SystemEntityColumn): readonly ChartPoint[] {
  if (column.points !== undefined) return column.points(rows)
  const points = buildMetricSamples(rows, (row) => {
    const field = physicalField(column, row.typeId)
    return Object.hasOwn(row.values, field) ? asNumber(value(row, field)) : undefined
  })
  const first = rows[0]
  return first !== undefined && registryColumn(first.typeId, physicalField(column, first.typeId))?.class === "cumulative"
    ? cumulativeRate(points)
    : points
}

function entityRowLabel(row: DataRow): string {
  const layout = registry.find((candidate) => candidate.typeId === row.typeId)
  const parts = layout === undefined ? [] : layout.identity
    .map((field) => rawText(value(row, field)))
    .filter((part): part is string => part !== null && part !== "")
  return parts.length === 0 ? entityRowKey(row) : parts.join(" · ")
}

export function entityRowKey(row: DataRow): string {
  const layout = registry.find((candidate) => candidate.typeId === row.typeId)
  if (layout === undefined || layout.identity.length === 0) return rowKey(row)
  return JSON.stringify([row.logicalName === "os_diskstats" ? "disk" : row.logicalName.startsWith("os_cgroup_v2_") ? "cgroup" : row.segmentId, row.typeId, layout.identity.map((field) => rawText(value(row, field)))])
}

export function systemEntityRows(data: HourData, section: string, cursor: number): readonly DataRow[] {
  const rows = snapshot(sectionRows(data, section), cursor)
  if (section.startsWith("os_cgroup_v2_")) return rows.map((row) => {
    const values: Record<string, Cell> = { ...row.values }
    if (section.endsWith("cpu")) {
      values.cgroup_used_cores = scaled(row, "usage_usec", 0.000_001)
      values.cgroup_user_cores = scaled(row, "user_usec", 0.000_001)
      values.cgroup_system_cores = scaled(row, "system_usec", 0.000_001)
      const quota = ratio(row, "quota_usec", "period_usec")
      values.cgroup_quota = quota !== null && quota > 0 ? quota : null
      const throttle = asNumber(value(row, "throttled_period_ratio"))
      values.throttled_period_ratio = throttle === null ? null : throttle * 100
      if (registry.find((layout) => layout.typeId === row.typeId)?.logicalName === "os_cgroup_cpu") {
        const path = rawText(value(row, "cgroup_path"))
        const scope = rawText(value(row, "scope"))
        const context = path === null || scope === null ? null : snapshot(sectionRows(data, "os_cgroup_context"), row.timestamp).find((candidate) => rawText(value(candidate, "cpu_path")) === path && rawText(value(candidate, "scope")) === scope) ?? null
        const cpuset = asNumber(value(context, "cpuset_cpus"))
        values.cpuset_cpus = cpuset !== null && cpuset > 0 ? cpuset : null
      }
    }
    if (section.endsWith("pids")) {
      values.tasks_current = value(row, "current")
      values.tasks_max = value(row, "max")
    }
    const device = deviceId(row)
    if (device !== null) values.device_id = device
    return { ...row, values }
  })
  const context = snapshot(sectionRows(data, "os_cgroup_context"), cursor)[0] ?? null
  const devices = section === "os_cgroup_io" ? cgroupDevicePresentations(data, cursor) : null
  const pathField = section === "os_cgroup_cpu" ? "cpu_path" : section === "os_cgroup_memory" ? "memory_path" : section === "os_cgroup_io" ? "io_path" : null
  const decorated = rows.map((row) => {
    const collectorContext = context !== null && pathField !== null
      && rawText(value(row, "cgroup_path")) === rawText(value(context, pathField))
      && rawText(value(row, "scope")) === rawText(value(context, "scope"))
      ? context
      : null
    const id = deviceId(row)
    return decorateSystemRow(row, collectorContext, id === null ? null : devices?.get(cgroupDeviceKey(rawText(value(row, "cgroup_path")), id)) ?? null)
  })
  return devices === null ? decorated : foldCgroupIoRows(decorated, devices)
}

interface HostDiskSnapshot {
  readonly edges: readonly DataRow[]
  readonly devices: readonly DataRow[]
  readonly mounts: readonly DataRow[]
  readonly parents: ReturnType<typeof blockParents>
}

export function hostDiskSnapshot(data: HourData, cursor: number): HostDiskSnapshot {
  const edges = snapshot(sectionRows(data, "os_block_topology"), cursor)
  return {
    edges,
    devices: snapshot(sectionRows(data, "os_diskstats"), cursor),
    mounts: snapshot(sectionRows(data, "os_mountinfo"), cursor),
    parents: blockParents(edges),
  }
}

export function hostDiskFacts(row: DataRow, { edges, devices, mounts, parents }: HostDiskSnapshot, t: Translate): DataRow {
  const presentation = cgroupDevicePresentation(row, mounts, devices, parents)
  const named = (id: string) => {
    const name = rawText(value(devices.find((device) => deviceId(device) === id) ?? null, "device"))
    return name === null ? id : `${name} ${id}`
  }
  const links = edges.flatMap((edge) => {
    const child = deviceId(edge)
    const major = rawText(value(edge, "parent_major"))
    const minor = rawText(value(edge, "parent_minor"))
    const parent = major === null || minor === null ? null : `${major}:${minor}`
    return child !== null && parent !== null && (child === deviceId(row) || parent === deviceId(row)) ? [`${named(child)} → ${named(parent)}`] : []
  })
  const associations = presentation?.associations.map((mount) => [mount.mountPoint, mount.source, mount.root === null ? null : `root ${mount.root}`, mount.via === null ? null : t("system.field.disk_mounts.via", { device: named(mount.via) })].filter((part) => part !== null).join(" · ")) ?? []
  return { ...row, values: { ...row.values, disk_mounts: associations.length === 0 ? null : associations.join("\n"), disk_links: links.length === 0 ? null : links.join("\n") } }
}

export function diskHistoryPoints(rows: readonly DataRow[], column: SystemEntityColumn, observedTimes: readonly number[]): readonly ChartPoint[] {
  const points = entityMetricPoints(rows, column)
  const times = [...new Set(observedTimes)].sort((left, right) => left - right)
  if (times.length === 0) return points
  const byTime = new Map(points.map((point) => [point.timestamp, point]))
  const predecessors = new Map(points.map((point, index) => [point.timestamp, points[index - 1]?.timestamp]))
  const needsPredecessor = column.points !== undefined || column.rate === true
    || rows.some((row) => registryColumn(row.typeId, physicalField(column, row.typeId))?.class === "cumulative")
  return times.map((timestamp, index) => {
    const point = byTime.get(timestamp)
    const previous = times[index - 1]
    return point === undefined ? { timestamp, segmentId: "", value: null }
      : needsPredecessor && previous !== undefined && predecessors.get(timestamp) !== previous ? { ...point, value: null } : point
  })
}

export function cgroupDevicePresentations(data: HourData, cursor: number): ReadonlyMap<string, CgroupDevicePresentation> {
  const presentations = new Map<string, CgroupDevicePresentation>()
  const mounts = snapshot(sectionRows(data, "os_mountinfo"), cursor)
  const devices = snapshot(sectionRows(data, "os_diskstats"), cursor)
  const parents = blockParents(snapshot(sectionRows(data, "os_block_topology"), cursor))
  const rows = snapshot(sectionRows(data, "os_cgroup_io"), cursor)
  for (const row of rows) {
    const path = rawText(value(row, "cgroup_path"))
    const charged = rows.filter((candidate) => rawText(value(candidate, "cgroup_path")) === path).map(deviceId).filter((id): id is string => id !== null)
    const presentation = cgroupDevicePresentation(row, mounts, devices, parents, charged)
    if (presentation !== null) presentations.set(cgroupDeviceKey(path, presentation.id), presentation)
  }
  return presentations
}

export interface CgroupLowerLayer {
  readonly id: string
  readonly name: string | null
  readonly rbytes: Cell
  readonly wbytes: Cell
  readonly rios: Cell
  readonly wios: Cell
}

// A lower layer charged for the same I/O leaves the table and rides along in
// the Inspector of the top-most charged device of its chain, counters intact.
function foldCgroupIoRows(rows: readonly DataRow[], devices: ReadonlyMap<string, CgroupDevicePresentation>): readonly DataRow[] {
  const owner = (row: DataRow): string | null => {
    const id = deviceId(row)
    return id === null ? null : devices.get(cgroupDeviceKey(rawText(value(row, "cgroup_path")), id))?.foldedInto ?? null
  }
  return rows.filter((row) => owner(row) === null).map((row) => {
    const id = deviceId(row)
    const path = rawText(value(row, "cgroup_path"))
    const layers: CgroupLowerLayer[] = rows
      .filter((candidate) => owner(candidate) === id && rawText(value(candidate, "cgroup_path")) === path)
      .map((layer) => ({
        id: deviceId(layer) ?? "—",
        name: devices.get(cgroupDeviceKey(path, deviceId(layer) ?? ""))?.device ?? null,
        rbytes: value(layer, "rbytes"),
        wbytes: value(layer, "wbytes"),
        rios: value(layer, "rios"),
        wios: value(layer, "wios"),
      }))
    return layers.length === 0 ? row : { ...row, values: { ...row.values, cgroup_lower_layers: { layers } } }
  })
}

function decorateSystemRow(row: DataRow, context: DataRow | null, presentation: CgroupDevicePresentation | null = null): DataRow {
  const values: Record<string, Cell> = { ...row.values }
  const pair = deviceId(row)
  if (pair !== null) values.device_id = pair
  if (row.logicalName === "os_diskstats") {
    values.read_bytes = scaled(row, "read_sectors", 512)
    values.write_bytes = scaled(row, "write_sectors", 512)
    values.read_latency_ms = ratio(row, "read_time_ms", "reads")
    values.write_latency_ms = ratio(row, "write_time_ms", "writes")
    values.device_busy = scaled(row, "io_time_ms", 0.1)
    values.average_queue = scaled(row, "io_weighted_time_ms", 0.001)
  } else if (row.logicalName === "os_mountinfo") {
    const availableBytes = ratio(row, "free_bytes", "total_bytes")
    const availableInodes = ratio(row, "available_inodes", "total_inodes")
    values.filesystem_available_percent = availableBytes === null ? null : availableBytes * 100
    values.inode_available_percent = availableInodes === null ? null : availableInodes * 100
  } else if (row.logicalName === "os_cgroup_cpu") {
    values.cgroup_used_cores = scaled(row, "usage_usec", 0.000_001)
    values.cgroup_user_cores = scaled(row, "user_usec", 0.000_001)
    values.cgroup_system_cores = scaled(row, "system_usec", 0.000_001)
    const usage = asNumber(value(row, "usage_usec"))
    const user = asNumber(value(row, "user_usec"))
    const system = asNumber(value(row, "system_usec"))
    values.cgroup_other_cores = usage === null || user === null || system === null || usage < user + system ? null : (usage - user - system) / 1_000_000
    const quota = ratio(row, "quota_usec", "period_usec")
    const quotaCores = quota !== null && quota > 0 ? quota : null
    const cpuset = asNumber(value(context, "cpuset_cpus"))
    const cpusetCpus = cpuset !== null && cpuset > 0 ? cpuset : null
    values.cgroup_quota = quotaCores
    values.cpuset_cpus = cpusetCpus
    values.cgroup_capacity = effectiveCpuCapacity(
      asNumber(value(context, "effective_cpu_quota_usec")),
      asNumber(value(context, "effective_cpu_period_usec")),
      cpusetCpus,
      context?.typeId === "1205002",
    )
  } else if (row.logicalName === "os_cgroup_memory") {
    const effective = asNumber(value(context, "effective_memory_max"))
    values.effective_memory_max = effective !== null && effective >= 0 ? effective : null
    values.kernel_other = difference(row, "kernel", ["slab"]) ?? null
    values.memory_unclassified = difference(row, "current", ["anon", "file", "kernel"]) ?? null
  } else if (row.logicalName === "os_cgroup_io") {
    values.cgroup_device = presentation === null ? null : cgroupDevicePrimary(presentation)
    values.cgroup_device_secondary = presentation === null ? null : cgroupDeviceSecondary(presentation)
    values.cgroup_device_chain = presentation === null || presentation.chain.length < 2 ? null : cgroupDeviceChain(presentation)
    values.cgroup_mount_associations = presentation === null || presentation.associations.length === 0 ? null : { associations: presentation.associations }
  } else if (row.logicalName === "os_cgroup_pids") {
    if (Object.hasOwn(row.values, "current")) values.tasks_current = value(row, "current")
    if (Object.hasOwn(row.values, "max")) values.tasks_max = value(row, "max")
  }
  return { ...row, values }
}

function cgroupMountAssociationText(association: CgroupMountAssociation, t: Translate): string {
  return association.infrastructure === true ? `${association.mountPoint} · ${t("system.cgroups.infrastructure_mount")}` : association.mountPoint
}

const LOWER_LAYER_FIELDS = ["rbytes", "wbytes", "rios", "wios"] as const

export function localizedSystemColumns(columns: readonly SystemEntityColumn[], section: string, locale: Locale, t: Translate): readonly SystemEntityColumn[] {
  if (section.startsWith("os_cgroup_v2_")) return columns.map((column) => {
    if (["max", "high", "tasks_max", "cgroup_quota"].includes(column.field)) return {
      ...column,
      renderNull: (row: DataRow) => <span>{(column.field === "cgroup_quota" ? asNumber(value(row, "quota_usec")) === -1 : (value(row, `${column.field === "tasks_max" ? "max" : column.field}_unlimited`) === true || (!registry.find((layout) => layout.typeId === row.typeId)?.columns.includes("max_unlimited") && ["max", "tasks_max"].includes(column.field) && Object.hasOwn(row.values, "max")))) ? t("system.cgroups.pids_unlimited") : t("system.cgroups.pids_unavailable")}</span>,
    }
    if (column.field === "events_source") return { ...column, render: (row: DataRow) => value(row, "events_source") === 1 ? "pids.events.local" : value(row, "events_source") === 2 ? "pids.events" : "—" }
    return column
  })
  if (section === "os_cgroup_io") return columns.map((column) => {
    if (column.field === "cgroup_device") return {
      ...column,
      render: (row: DataRow) => {
        const primary = rawText(value(row, "cgroup_device")) ?? deviceId(row) ?? "—"
        const secondary = rawText(value(row, "cgroup_device_secondary"))
        const associations = cgroupAssociations(row)
        const preferred = [...new Set(associations.filter(({ infrastructure }) => infrastructure !== true).map(({ mountPoint }) => mountPoint))]
        const title = [primary, secondary, deviceId(row), ...associations.map((association) => cgroupMountAssociationText(association, t))]
          .filter((part, index, all): part is string => part !== null && all.indexOf(part) === index)
          .join(" · ")
        return <span className="grid w-full min-w-0 leading-[15px]" data-testid="cgroup-device-cell" title={title}>
          <span className="block overflow-hidden text-ellipsis whitespace-nowrap text-fg">{primary}{preferred.length > 1 ? ` +${preferred.length - 1}` : ""}</span>
          {secondary !== null && <span className="block overflow-hidden text-ellipsis whitespace-nowrap text-fg3">{secondary}</span>}
        </span>
      },
      renderNull: (row: DataRow) => <span>{deviceId(row) ?? "—"}</span>,
    }
    if (column.field === "cgroup_mount_associations") return {
      ...column,
      render: (row: DataRow) => cgroupAssociations(row).map((association) => cgroupMountAssociationText(association, t)).join("; "),
    }
    if (column.field === "cgroup_lower_layers") return {
      ...column,
      render: (row: DataRow) => <span className="grid gap-0.5">{cgroupLowerLayers(row).map((layer) => <span key={layer.id}>{[
        layer.name === null ? layer.id : `${layer.name} ${layer.id}`,
        ...LOWER_LAYER_FIELDS.map((field) => `${t(`system.field.${field}.label`)} ${cellAriaValue(layer[field], { field, kind: field === "rbytes" || field === "wbytes" ? "bytes" : "number", rate: true }, locale, t)}`),
      ].join(" · ")}</span>)}</span>,
    }
    return column
  })
  if (section === "os_cgroup_memory") return columns.map((column) => column.field !== "max" ? column : {
    ...column,
    renderNull: (row: DataRow) => <span>{(Object.hasOwn(row.values, "max_unlimited")
      ? value(row, "max_unlimited") === true : Object.hasOwn(row.values, "max"))
      ? t("system.cgroups.pids_unlimited") : t("system.cgroups.pids_unavailable")}</span>,
  })
  if (section === "os_cgroup_pids") return columns.map((column) => column.field !== "tasks_max" ? column : {
    ...column,
    renderNull: (row: DataRow) => <span>{Object.hasOwn(row.values, "max") ? t("system.cgroups.pids_unlimited") : t("system.cgroups.pids_unavailable")}</span>,
  })
  return columns
}

export function systemEntityInspectorTitle(section: string, row: DataRow, label: string): string {
  if (section === "os_diskstats") return `${rawText(value(row, "device")) ?? label} · ${deviceId(row) ?? "—"}`
  if (section.startsWith("os_cgroup_v2_")) return [label, rawText(value(row, "cgroup_path")), section.endsWith("io") ? deviceId(row) : null].filter((part) => part !== null).join(" · ")
  if (section !== "os_cgroup_io") return `${label} · ${entityRowLabel(row)}`
  const id = deviceId(row)
  return [label, rawText(value(row, "cgroup_device")) ?? id, id].filter((part, index, all): part is string => part !== null && all.indexOf(part) === index).join(" · ")
}

function cgroupAssociations(row: DataRow): readonly CgroupMountAssociation[] {
  const stored = value(row, "cgroup_mount_associations")
  if (stored === null || typeof stored !== "object" || Array.isArray(stored)) return []
  const associations = (stored as { readonly associations?: unknown }).associations
  return Array.isArray(associations) ? associations.filter(isCgroupMountAssociation) : []
}

function isCgroupMountAssociation(candidate: unknown): candidate is CgroupMountAssociation {
  return candidate !== null && typeof candidate === "object" && typeof (candidate as { readonly mountPoint?: unknown }).mountPoint === "string"
}

function cgroupLowerLayers(row: DataRow): readonly CgroupLowerLayer[] {
  const stored = value(row, "cgroup_lower_layers")
  if (stored === null || typeof stored !== "object" || Array.isArray(stored)) return []
  const layers = (stored as { readonly layers?: unknown }).layers
  return Array.isArray(layers) ? layers.filter((layer): layer is CgroupLowerLayer => layer !== null && typeof layer === "object" && typeof (layer as { readonly id?: unknown }).id === "string") : []
}

export function deviceId(row: DataRow): string | null {
  const major = rawText(value(row, "major"))
  const minor = rawText(value(row, "minor"))
  return major === null || minor === null ? null : `${major}:${minor}`
}

export function effectiveCpuCapacity(quotaUsec: number | null, periodUsec: number | null, cpuset: number | null, observedScope = false): number | null {
  const cpusetCpus = cpuset !== null && Number.isFinite(cpuset) && cpuset > 0 ? cpuset : null
  if (quotaUsec === -1) return cpusetCpus
  if (quotaUsec === null || periodUsec === null || !Number.isFinite(quotaUsec) || !Number.isFinite(periodUsec)
    || quotaUsec <= 0 || periodUsec <= 0) return observedScope ? cpusetCpus : null
  const quotaCores = quotaUsec / periodUsec
  return cpusetCpus === null ? quotaCores : Math.min(quotaCores, cpusetCpus)
}

function rowKey(row: DataRow): string { return `${row.segmentId}:${row.typeId}:${row.ordinal}` }

export function distinctTimes(points: readonly ChartPoint[]): number {
  return new Set(points.map((point) => point.timestamp)).size
}
