import { REGISTRY_BY_TYPE_ID, type SectionRequest, type SegmentBound, type SnapshotOrder, type SnapshotRequestGroup } from "./api-model"
import { supportsPostgresDerivedOrder, unique } from "./postgres-metrics"

export function segmentAt(segments: readonly SegmentBound[], at: number): string | null {
  return segmentBoundAt(segments, at)?.id ?? null
}

export function segmentBoundAt(segments: readonly SegmentBound[], at: number): SegmentBound | null {
  return newestSegment(segments.filter((segment) => segment.minTs <= at && segment.maxTs >= at))
    ?? newestSegment(segments.filter((segment) => segment.maxTs <= at))
}

export function recordedLayouts(segments: readonly SegmentBound[], logicalName: string): readonly string[] {
  return unique(segments.flatMap((segment) => segment.sections
    .filter((section) => section.logicalName === logicalName)
    .map((section) => section.typeId)))
}

export function cgroupLegacySection(section: string): string | null {
  return /^os_cgroup_v2_(cpu|memory|io|pids)$/.test(section) ? section.replace("_v2_", "_") : null
}

export function matchesSnapshotSection(requested: string, actual: string): boolean {
  return requested === actual || cgroupLegacySection(requested) === actual
}

export function snapshotRequestGroups(
  segments: readonly SegmentBound[],
  at: number,
  requests: readonly SectionRequest[],
): readonly SnapshotRequestGroup[] {
  const eligible = segments.filter((segment) => segment.minTs <= at)
  const grouped = new Map<string, { anchor: SegmentBound; requests: SectionRequest[] }>()
  const add = (anchor: SegmentBound, resolved: readonly SectionRequest[]) => {
    if (resolved.length === 0) return
    const group = grouped.get(anchor.id)
    if (group === undefined) grouped.set(anchor.id, { anchor, requests: [...resolved] })
    else group.requests.push(...resolved)
  }
  for (const request of requests) {
    const matching = eligible.flatMap((segment) => segment.sections
      .filter((section) => matchesSnapshotSection(request.section, section.logicalName) && requestAcceptsLayout(request, section.typeId))
      .map((section) => ({ segment, typeId: section.typeId })))
    if (matching.length === 0) continue
    if (request.pageSize !== undefined || request.group !== undefined) {
      const anchor = newestSegment(matching.map(({ segment }) => segment))
      if (anchor !== null) add(anchor, requestsForSegment([request], anchor))
      continue
    }
    const anchors = new Map<string, { anchor: SegmentBound; typeIds: string[] }>()
    for (const typeId of unique(matching.map((candidate) => candidate.typeId))) {
      const anchor = newestSegment(matching
        .filter((candidate) => candidate.typeId === typeId)
        .map((candidate) => candidate.segment))
      if (anchor === null) continue
      const assigned = anchors.get(anchor.id)
      if (assigned === undefined) anchors.set(anchor.id, { anchor, typeIds: [typeId] })
      else assigned.typeIds.push(typeId)
    }
    if (anchors.size === 1) {
      const assigned = anchors.values().next().value
      if (assigned !== undefined) add(assigned.anchor, requestsForSegment([request], assigned.anchor))
      continue
    }
    for (const { anchor, typeIds } of anchors.values()) {
      for (const typeId of typeIds) {
        add(anchor, requestsForSegment([{ ...request, typeId }], anchor))
      }
    }
  }
  return [...grouped.values()]
}

function requestAcceptsLayout(request: SectionRequest, typeId: string): boolean {
  if (request.typeId !== undefined && request.typeId !== typeId) return false
  if (request.typeIds !== undefined && !request.typeIds.includes(typeId)) return false
  const fields = request.fieldsByType?.[typeId] ?? request.fields
  if (fields === undefined) return request.fieldsByType === undefined
  const physical = new Set(REGISTRY_BY_TYPE_ID.get(typeId)?.columns ?? [])
  return fields.some((field) => physical.has(field))
}

function newestSegment(segments: readonly SegmentBound[]): SegmentBound | null {
  let newest: SegmentBound | null = null
  for (const segment of segments) {
    if (newest === null || compareSegmentIds(segment.id, newest.id) > 0) newest = segment
  }
  return newest
}

function compareSegmentIds(left: string, right: string): number {
  if (/^-?\d+$/.test(left) && /^-?\d+$/.test(right)) {
    const leftId = BigInt(left)
    const rightId = BigInt(right)
    return leftId < rightId ? -1 : leftId > rightId ? 1 : 0
  }
  return left.localeCompare(right, undefined, { numeric: true })
}

export function requestsForSegment(
  requests: readonly SectionRequest[],
  segment: SegmentBound,
): readonly SectionRequest[] {
  return requests.flatMap((request) => {
    const typeIds = segment.sections
      .filter((section) => matchesSnapshotSection(request.section, section.logicalName))
      .map((section) => section.typeId)
      .filter((typeId) => request.typeId === undefined || request.typeId === typeId)
      .filter((typeId) => request.typeIds === undefined || request.typeIds.includes(typeId))
    if (typeIds.length === 0) return []
    if (request.group !== undefined) return [request]
    if (request.fields === undefined && request.fieldsByType === undefined) return [request]
    if (request.fields !== undefined
      && request.fieldsByType === undefined
      && request.typeIds === undefined
      && batchableSnapshotSection(request)) {
      const physical = new Set(typeIds.flatMap((typeId) => REGISTRY_BY_TYPE_ID.get(typeId)?.columns ?? []))
      const fields = unique(request.fields.filter((field) => physical.has(field)))
      return fields.length === 0 ? [] : [{ section: request.section, fields }]
    }
    const global = request.pageSize !== undefined && request.fieldsByType !== undefined
    const { fieldsByType: _fieldsByType, typeIds: _typeIds, ...base } = request
    const groups = global ? [unique(typeIds)] : unique(typeIds).map((typeId) => [typeId])
    return groups.flatMap((types) => {
      const physical = new Set(types.flatMap((typeId) => REGISTRY_BY_TYPE_ID.get(typeId)?.columns ?? []))
      const projection = types.flatMap((typeId) => request.fieldsByType?.[typeId] ?? request.fields ?? [])
      const fields = unique(projection.filter((field) => physical.has(field)))
      // An empty projection would request every column.
      if (fields.length === 0) return []
      const keep = (candidates: readonly string[]) => candidates.filter((field) => field.startsWith("derived.")
        ? types.some((typeId) => supportsPostgresDerivedOrder(typeId, field))
        : physical.has(field))
      const order = request.order === undefined
        ? undefined
        : Object.fromEntries(Object.entries(request.order).map(([name, candidates]) => [name, keep(candidates)]))
      return [{
        ...base,
        ...(global ? {} : { typeId: types[0] }),
        fields,
        ...(request.defaultOrder === undefined ? {} : { defaultOrder: keep(request.defaultOrder) }),
        ...(order === undefined ? {} : { order }),
        ...(request.fallbackOrder === undefined ? {} : { fallbackOrder: keep(request.fallbackOrder) }),
      }]
    })
  })
}

export function batchableSnapshotSection(section: SectionRequest): boolean {
  return section.typeId === undefined
    && section.pageSize === undefined
    && section.defaultOrder === undefined
    && section.order === undefined
    && section.fallbackOrder === undefined
    && section.group === undefined
}

export function snapshotOrder(section: SectionRequest, chosen: SnapshotOrder | undefined): readonly string[] {
  const requested = chosen === undefined ? section.defaultOrder : requestedSnapshotOrder(section, chosen)
  if (requested !== undefined && requested.length > 0) return unique(requested)
  if (chosen !== undefined && section.defaultOrder !== undefined && section.defaultOrder.length > 0) {
    return unique(section.defaultOrder)
  }
  return unique(section.fallbackOrder ?? [])
}

export function requestedSnapshotOrder(section: SectionRequest, chosen: SnapshotOrder): readonly string[] | undefined {
  return section.order === undefined
    ? section.fields?.includes(chosen.column) === true ? [chosen.column] : undefined
    : section.order[chosen.column]
}
