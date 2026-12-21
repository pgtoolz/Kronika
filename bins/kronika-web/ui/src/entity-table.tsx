import {
  type ColumnDef,
  type ColumnSizingState,
  flexRender,
  getCoreRowModel,
  getSortedRowModel,
  type SortingState,
  useReactTable,
} from "@tanstack/react-table"
import { useVirtualizer } from "@tanstack/react-virtual"
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore, type ReactNode } from "react"

import type { Cell, DataRow, Finding } from "./api"
import { fittedWidth, headerWidths, widestCell } from "./column-size"
import type { DetailValueRole } from "./detail-list"
import { useDisplayTime } from "./display-time-context"
import { globMatcher } from "./glob"
import { InspectorRelatedPortal } from "./inspector"
import { LabelHelp, type Translate } from "./help"
import { rowMatchesLocator } from "./locator"
import { parseSearch, rowMatchesSearch, type SearchSurface } from "./search"
import { IDLE_SEARCH_REQUEST, SearchRequestMessage, type SearchRequestState } from "./search-request"
import { TableRequestMessage, tableRequestState, type TableRequestPhase } from "./table-request"
import { TableFilter } from "./table-filter"
import { asNumber, estimatedRows, humanBytes, humanCores, humanDuration, humanPercent, identifier, measure, rawText, value, type Locale } from "./model"
import { semanticValueTone } from "./value-tone"

// Must match --spacing-row.
const ROW_PX = 26
const COARSE_ROW_PX = 44
const COARSE_POINTER = "(hover: none), (pointer: coarse)"
const SKELETON_ROWS = 8
// Past half the narrow rung, a pinned column leaves room for no other.
const NARROW_STICKY_MAX = 260

function coarsePointer(): boolean {
  return typeof window !== "undefined" && window.matchMedia(COARSE_POINTER).matches
}

function subscribeCoarsePointer(listener: () => void): () => void {
  if (typeof window === "undefined") return () => {}
  const media = window.matchMedia(COARSE_POINTER)
  media.addEventListener("change", listener)
  return () => media.removeEventListener("change", listener)
}

export function entityRowHeight(coarse: boolean): number {
  return coarse ? COARSE_ROW_PX : ROW_PX
}

// @tanstack/react-table 8.21.3 owns its document touchmove/touchend listeners
// internally. A cancelled or unmounted touch gesture may never produce
// touchend, so invoke the library's own end handler instead of duplicating
// its resize state. A synthetic event with no touches ends the gesture without
// applying another width delta.
function cancelTableTouchResize(): void {
  const end = new Event("touchend")
  Object.defineProperty(end, "touches", { value: [] })
  document.dispatchEvent(end)
}

export interface EntityColumn {
  readonly field: string
  readonly group?: string
  readonly physicalField?: string | Readonly<Record<string, string>>
  readonly label: string
  readonly help?: string
  readonly render?: (row: DataRow) => ReactNode
  readonly renderNull?: (row: DataRow) => ReactNode
  readonly filterValue?: (row: DataRow) => string | null
  readonly sortValue?: (row: DataRow) => string | number | boolean | null
  readonly rate?: boolean
  readonly valueScale?: number | null
  readonly kind?: "id" | "number" | "estimated_rows" | "text" | "timestamp" | "bytes" | "kib" | "milliseconds" | "duration" | "microseconds" | "percent" | "cores" | "boolean"
  readonly detailValueRole?: DetailValueRole
  readonly width?: number
  readonly expandToHeader?: boolean
  readonly sticky?: boolean | string
  readonly sortable?: boolean
  readonly available?: ((row: DataRow) => boolean) | undefined
}

export function detailValueRoleForColumn(column: Pick<EntityColumn, "detailValueRole" | "kind">): DetailValueRole {
  return column.detailValueRole ?? (column.kind === "id" || column.kind === "timestamp" ? "machine" : "semantic")
}

export interface TableOrder {
  readonly column: string
  readonly descending: boolean
}

const DATABASE_GROUPS = {
  work: "numbackends xact_commit xact_rollback sessions conflicts deadlocks",
  tuples: "tup_returned tup_fetched tup_inserted tup_updated tup_deleted",
  buffers: "blks_read blks_hit blk_read_time blk_write_time temp_files temp_bytes",
  conflicts: "xact_rollback conflicts deadlocks frozen_xid_age",
}

export function keyColumns(all: readonly EntityColumn[], surface: SearchSurface | undefined, group: string, order?: string, finding?: Finding | null, findingField?: string | null): readonly EntityColumn[] {
  const has = (field: string) => all.some((column) => column.field === field)
  let names: string
  switch (surface) {
    case "os_process":
      names = has("process_stat") ? "pid command user cpu_percent mem_percent rmem_kb process_stat starttime cpu_time_seconds"
        : has("utime") ? "pid command utime stime rundelay_ns blkdelay_ticks nvcsw nivcsw state"
        : has("read_bytes") ? "pid command read_bytes write_bytes blkdelay_ticks syscr syscw state"
        : "pid command ppid user effective_user num_threads tty state"
      if (has("rmem_kb") && !has("process_stat")) return all
      break
    case "pg_stat_database":
      names = "datname " + (Object.keys(DATABASE_GROUPS).includes(group) ? DATABASE_GROUPS[group as keyof typeof DATABASE_GROUPS]
        : "numbackends xact_commit xact_rollback blks_read temp_bytes deadlocks frozen_xid_age")
      break
    case "pg_stat_progress_vacuum":
      names = "vacuum_seen datname pid is_autovacuum phase vacuum_progress heap_blks_scanned index_vacuum_count vacuum_no_movement"
      break
    case "pg_stat_user_tables":
    case "pg_stat_user_indexes":
    case "pg_stat_statements":
    case "pg_store_plans": {
      const identity = surface === "pg_store_plans" ? ["plan_summary", "queryid", "planid"] : []
      const grouped = all[0]?.field === "tablespace"
      const preferred = all.filter(({ field }) => grouped || field !== "tablespace")
      const limit = has("xid_age") ? 7 : 8
      names = [...new Set([...identity, ...preferred.map(({ field }) => field)])].slice(0, limit).join(" ")
      break
    }
    default: return all
  }
  const visible = new Set(names.split(" "))
  if (order) visible.add(order)
  if (finding && findingField) for (const column of all) {
    if (locatorMatchesColumn(column, finding.typeId, findingField)) visible.add(column.field)
  }
  return [...visible].flatMap((key) => {
    const column = all.find((candidate) => candidate.field === key)
    if (!column) return []
    if (key === "command" && has("process_stat")) return [{ ...column, width: 360 }]
    return [column]
  })
}

function renderField(field: EntityColumn, row: DataRow, locale: Locale, t: Translate) {
  const stored = value(row, field.field)
  if (stored === null && field.renderNull !== undefined) return field.renderNull(row)
  return field.render === undefined ? <Cell at={row.relation ? row.timestamp : null} cell={stored} field={field.field} kind={field.kind} locale={locale} rate={field.rate} t={t} valueScale={field.valueScale} /> : field.render(row)
}

export function EntityTable({
  accessory,
  className,
  leading,
  columns: allFields,
  contentSized = false,
  contextLabel,
  empty,
  noMatch,
  finding,
  findingField,
  filterRows,
  label,
  locale,
  onOrder,
  onPattern,
  onNearEnd,
  onContextClear,
  onSelect,
  order,
  pattern = "",
  serverSorted,
  rowKey = defaultKey,
  rowLabel,
  rowPx,
  rows,
  requestPhase = "ready",
  searchGrouped = false,
  searchRequest = IDLE_SEARCH_REQUEST,
  searchSurface,
  selectedKey,
  status,
  testId,
  t,
}: {
  readonly accessory?: ReactNode | undefined
  readonly className?: string | undefined
  readonly leading?: ReactNode | undefined
  readonly columns: readonly EntityColumn[]
  readonly contentSized?: boolean | undefined
  readonly contextLabel?: string | undefined
  readonly empty: string
  readonly noMatch?: ReactNode
  readonly finding?: Finding | null | undefined
  readonly findingField?: string | null | undefined
  readonly filterRows?: ((rows: readonly DataRow[], pattern: string) => readonly DataRow[]) | undefined
  readonly label: string
  readonly locale: Locale
  readonly onOrder?: ((order: TableOrder | null) => void) | undefined
  readonly onPattern?: ((pattern: string) => void) | undefined
  readonly onNearEnd?: (() => void) | undefined
  readonly onContextClear?: (() => void) | undefined
  readonly onSelect?: (row: DataRow) => void
  readonly pattern?: string | undefined
  readonly order?: TableOrder | undefined
  readonly serverSorted?: boolean | undefined
  readonly rowKey?: (row: DataRow) => string
  readonly rowLabel?: ((row: DataRow) => string) | undefined
  // A table whose cells stack two lines asks for taller rows; coarse pointers
  // never get less than their own minimum.
  readonly rowPx?: number | undefined
  readonly rows: readonly DataRow[]
  readonly requestPhase?: TableRequestPhase | undefined
  readonly searchGrouped?: boolean | undefined
  readonly searchRequest?: SearchRequestState | undefined
  readonly searchSurface?: SearchSurface | undefined
  readonly selectedKey?: string | null
  readonly status?: ReactNode | undefined
  readonly testId?: string
  readonly t: Translate
}) {
  const [sizing, setSizing] = useState<ColumnSizingState>({})
  const [allColumns, setAllColumns] = useState(false)
  const [group, setGroup] = useState("")
  const compactFields = useMemo(() => keyColumns(allFields, searchSurface, group, order?.column, finding, findingField),
    [allFields, searchSurface, group, order?.column, finding, findingField])
  const fields = allColumns ? allFields : compactFields
  const rowHeight = Math.max(rowPx ?? 0, entityRowHeight(useSyncExternalStore(subscribeCoarsePointer, coarsePointer, () => false)))
  const ordering = useMemo<SortingState>(() => order === undefined
    ? []
    : [{ id: order.column, desc: order.descending }], [order])
  const parent = useRef<HTMLDivElement>(null)
  const activity = searchSurface === "pg_stat_activity"
  const sqlRows = activity || searchSurface === "pg_stat_statements"
  const fluid = sqlRows ? "query" : searchSurface === "os_process" ? "command"
    : searchSurface === "pg_stat_progress_vacuum" ? "datname" : undefined
  const [viewport, setViewport] = useState(0)
  useLayoutEffect(() => {
    const root = parent.current
    if (!fluid || root === null) return
    const measure = () => setViewport(root.clientWidth)
    measure()
    const observer = new ResizeObserver(measure)
    observer.observe(root)
    return () => observer.disconnect()
  }, [fluid])
  // TanStack still gives an explicit drag size precedence over this default.
  const free = viewport - TABLE_END_GUTTER - fields.reduce((sum, field) =>
    field.field === fluid ? sum : sum + (sizing[field.field] ?? field.width ?? 128), 0)
  const fluidWidth = Math.max(fluid === "command" ? 205 : 156, free)
  const columns = useMemo<ColumnDef<DataRow>[]>(() => fields.map((field) => ({
    ...tableSortColumn(field, order, searchSurface),
    cell: ({ row }) => renderField(field, row.original, locale, t),
    header: () => t(field.label),
    id: field.field,
    enableSorting: serverSorted === true ? field.sortable === true : field.sortable !== false,
    meta: {
      group: field.group,
      numeric: NUMERIC_KINDS.has(field.kind ?? "text"),
      sticky: field.sticky,
      wide: (field.width ?? 128) > NARROW_STICKY_MAX,
      help: field.help,
      label: field.label,
    },
    size: field.field === fluid && viewport > 0 ? fluidWidth : field.width ?? 128,
  })), [fluid, fields, locale, order, fluidWidth, searchSurface, serverSorted, t, viewport])
  const data = useMemo(
    () => {
      const filtered = filterRows === undefined
        ? filterTableRows(rows, allFields, pattern, serverSorted === true, searchSurface)
        : [...filterRows(rows, pattern)]
      return searchSurface === "pg_stat_activity"
        ? filtered.sort((left, right) => (asNumber(value(left, "pid")) ?? 0) - (asNumber(value(right, "pid")) ?? 0))
        : filtered
    },
    [allFields, filterRows, pattern, rows, searchSurface, serverSorted],
  )
  const table = useReactTable({
    columns,
    data,
    getCoreRowModel: getCoreRowModel(),
    getRowId: (row) => rowKey(row),
    getSortedRowModel: getSortedRowModel(),
    manualSorting: serverSorted === true,
    onSortingChange: (updater) => {
      const next = typeof updater === "function" ? updater(ordering) : updater
      const first = next[0]
      onOrder?.(first === undefined ? null : { column: first.id, descending: first.desc })
    },
    columnResizeMode: "onChange",
    enableColumnResizing: true,
    onColumnSizingChange: setSizing,
    state: { columnSizing: sizing, sorting: ordering },
  })
  useEffect(() => {
    document.addEventListener("touchcancel", cancelTableTouchResize)
    document.addEventListener("pointercancel", cancelTableTouchResize)
    return () => {
      document.removeEventListener("touchcancel", cancelTableTouchResize)
      document.removeEventListener("pointercancel", cancelTableTouchResize)
      cancelTableTouchResize()
    }
  }, [])
  const pinnedLeft = stickyOffsets(table.getVisibleLeafColumns().map((column) => ({
    id: column.id,
    size: column.getSize(),
    sticky: isSticky(column.columnDef.meta),
  })))
  const head = useRef<HTMLDivElement>(null)
  const [headHeight, setHeadHeight] = useState(34)
  const [horizontalRailHeight, setHorizontalRailHeight] = useState(0)
  const automatic = useRef<ColumnSizingState>({})
  useLayoutEffect(() => {
    const measured = head.current?.getBoundingClientRect().height
    if (measured !== undefined && measured !== headHeight) setHeadHeight(measured)
  }, [fields, headHeight, locale, rowHeight])
  useEffect(() => {
    const row = head.current
    if (row === null) return
    const wanted = headerWidths(row)
    setSizing((current) => {
      const next = { ...current }
      fields.forEach((field, index) => {
        const needed = wanted[index]
        const own = current[field.field] === undefined || current[field.field] === automatic.current[field.field]
        if (needed === undefined || !own) return
        if (field.expandToHeader === false) {
          delete next[field.field]
          delete automatic.current[field.field]
          return
        }
        if (needed > (field.width ?? 128)) {
          next[field.field] = needed
          automatic.current[field.field] = needed
        } else {
          delete next[field.field]
        }
      })
      return next
    })
  }, [fields, locale])
  const fit = useCallback((id: string, index: number) => {
    const root = parent.current
    if (root === null) return
    setSizing((current) => ({ ...current, [id]: fittedWidth(widestCell(root, index)) }))
  }, [])
  const rendered = table.getRowModel().rows
  const virtual = useVirtualizer({ count: rendered.length, estimateSize: () => rowHeight, getScrollElement: () => parent.current, overscan: 10 })
  useLayoutEffect(() => virtual.measure(), [rowHeight, virtual])
  const sessionIndex = sqlRows && selectedKey ? rendered.findIndex((row) => row.id === selectedKey) : -1
  const stepSession = (index: number) => {
    const next = rendered[index]
    if (!next) return
    onSelect?.(next.original)
    virtual.scrollToIndex(index, { align: "auto" })
  }
  const sessionNav = sessionIndex >= 0 && <span className="session-nav">
    <button type="button" aria-label={t(activity ? "pg.activity.previous" : "pg.statement.previous")} disabled={sessionIndex === 0} onClick={() => stepSession(sessionIndex - 1)}>↑</button>
    {sessionIndex + 1} / {rendered.length}
    <button type="button" aria-label={t(activity ? "pg.activity.next" : "pg.statement.next")} disabled={sessionIndex + 1 === rendered.length} onClick={() => stepSession(sessionIndex + 1)}>↓</button>
  </span>
  const lastVirtualIndex = virtual.getVirtualItems().at(-1)?.index ?? -1
  useEffect(() => {
    if (onNearEnd !== undefined && rendered.length !== 0 && lastVirtualIndex >= rendered.length - 10) onNearEnd()
  }, [lastVirtualIndex, onNearEnd, rendered.length])
  const locatedIndex = finding === null || finding === undefined
    ? -1
    : rendered.findIndex((row) => rowMatchesLocator(row.original, finding))
  useLayoutEffect(() => {
    // Clear retained vertical offset before switching to horizontal-only scrolling.
    if (contentSized && parent.current !== null) parent.current.scrollTop = 0
  }, [contentSized, rendered.length])
  useEffect(() => {
    if (!contentSized && locatedIndex >= 0) virtual.scrollToIndex(locatedIndex, { align: "center" })
  }, [contentSized, finding, locatedIndex, virtual])
  const width = table.getTotalSize()
  // Keep the final header control and cell inside the scrollable edge.
  const contentWidth = width + TABLE_END_GUTTER
  useLayoutEffect(() => {
    const root = parent.current
    if (root === null || !contentSized) {
      setHorizontalRailHeight(0)
      return
    }
    const measureRail = () => {
      const measured = root.scrollWidth > root.clientWidth + 1 ? root.offsetHeight - root.clientHeight : 0
      setHorizontalRailHeight((current) => current === measured ? current : measured)
    }
    measureRail()
    const observer = new ResizeObserver(measureRail)
    observer.observe(root)
    return () => observer.disconnect()
  }, [contentSized, rendered.length, width])
  const contentSize = !contentSized ? undefined
    : rendered.length === 0 && requestPhase !== "pending" ? { height: "auto", minHeight: 72 }
    : { height: (rendered.length === 0 ? 72 : Math.min(310, headHeight + rendered.length * rowHeight)) + horizontalRailHeight, minHeight: 0 }
  const virtualHeight = virtual.getTotalSize()
  const searchPending = searchRequest.phase === "pending"
  const searchMessage = searchRequest.phase === "pending" || searchRequest.phase === "error"
    ? <SearchRequestMessage request={searchRequest} t={t} />
    : null
  const request = tableRequestState(requestPhase, rendered.length !== 0)
  const requestMessage = request.phase === "ready" ? null : <TableRequestMessage request={request} t={t} />
  const activeMessage = searchPending
    ? searchMessage
    : request.phase === "pending" ? requestMessage : searchMessage ?? requestMessage
  const busy = searchPending || request.phase === "pending"
  const standaloneMessage = activeMessage !== null && status === undefined && onPattern === undefined && contextLabel === undefined
  const headers = table.getHeaderGroups()[0]?.headers ?? []

  const showFields = searchSurface !== undefined && onSelect !== undefined && selectedKey != null
  const selected = showFields ? rendered.find((row) => row.id === selectedKey)?.original : undefined
  const columnControls = <>
    {searchSurface === "pg_stat_database" && !allColumns && <select className="chart-action" aria-label={t("table.keys")} value={group} onChange={(event) => setGroup(event.currentTarget.value)}>
      <option value="">{t("table.keys")}</option>
      {Object.keys(DATABASE_GROUPS).map((id) => <option key={id} value={id}>{t(`pg.group.${id}`)}</option>)}
    </select>}
    {compactFields.length < allFields.length && <button className="chart-action whitespace-nowrap" type="button" data-testid="column-mode" aria-pressed={allColumns}
      onClick={() => setAllColumns(!allColumns)}>{t(allColumns ? "table.keys" : "table.all")}</button>}
  </>
  return <section aria-busy={searchPending} className={`entity-table relative min-w-0 overflow-hidden bg-s1${contentSized ? "" : " pg-stretch"}${className === undefined ? "" : ` ${className}`}`} data-testid={testId}>
    {status !== undefined && onPattern === undefined && contextLabel === undefined && <div className="flex min-h-[26px] min-w-0 items-center gap-x-[14px] overflow-hidden whitespace-nowrap border-b border-line2 bg-[color-mix(in_srgb,var(--color-s2)_82%,transparent)] px-[7px] py-1 text-xs text-fg3 [&_strong]:font-semibold [&_strong]:text-fg2" data-testid="table-status">{activeMessage ?? status}</div>}
    {(onPattern !== undefined || contextLabel !== undefined) && <TableFilter accessory={<>{sessionNav}{accessory}{columnControls}</>} context={contextLabel} leading={leading} grouped={searchGrouped} kept={serverSorted === true && filterRows === undefined ? -1 : data.length} onContextClear={onContextClear} onPattern={onPattern} pattern={pattern} status={activeMessage ?? status} surface={searchSurface ?? "os_process"} t={t} total={rows.length} />}
    {standaloneMessage && <div className="pointer-events-none absolute left-2 right-2 top-[calc(var(--spacing-head)+4px)] z-40 flex min-h-[24px] items-center rounded-[var(--radius-xs)] border border-line2 bg-s1/95 px-2 py-1 text-xs text-fg3 shadow-sm">{activeMessage}</div>}
    <div aria-busy={busy} aria-label={label} className={`entity-scroll relative h-[min(310px,36vh)] min-h-[154px] [scroll-padding-inline-end:8px] focus-visible:outline focus-visible:outline-2 focus-visible:outline-accent [.process-table_&]:h-auto [.process-table_&]:min-h-0 [.process-table_&]:flex-1 [.pg-entity-layout_&]:h-[min(560px,calc(100dvh-475px))] [.pg-entity-layout_&]:min-h-[100px] [.pg-table-shell_.pg-entity-layout_&]:h-auto [.pg-table-shell_.pg-entity-layout_&]:min-h-0 [.pg-table-shell_.pg-entity-layout_&]:flex-1${contentSized ? " box-content overflow-x-auto overflow-y-hidden" : " overflow-auto"}`} data-scroll-axis={contentSized ? "horizontal" : "both"} ref={parent} role="table" style={contentSize} tabIndex={0}>
      <div className="entity-head sticky top-0 z-30 flex h-head min-w-full bg-s2 pr-2 empty:hidden coarse:h-11 [&_[role=columnheader]]:select-none" ref={head} role="row" style={{ width: contentWidth }}>
        {headers.map((header, index) => {
          const sorted = header.column.getIsSorted()
          const group = columnGroup(header.column.columnDef.meta)
          const firstInGroup = group && group !== columnGroup(headers[index - 1]?.column.columnDef.meta)
          return <div aria-sort={sorted === false ? undefined : sorted === "asc" ? "ascending" : "descending"} className={sticky(header.column.columnDef.meta, true) + (firstInGroup ? GROUP_CLASS : "")} key={header.id} role="columnheader" style={{ left: pinnedLeft.get(header.column.id), width: header.getSize() }}>
            {group && firstInGroup && <span className="entity-col-group" aria-hidden="true">{t(group)}</span>}
            <button className="entity-sort flex h-full min-w-0 flex-auto cursor-pointer items-center justify-between border-0 bg-transparent p-0 text-left text-[inherit] disabled:cursor-default [&>span]:overflow-hidden [&>span]:text-ellipsis [&>span]:whitespace-nowrap" disabled={!header.column.getCanSort()} onClick={serverSorted === true
              ? () => onOrder?.(nextServerOrder(order, header.column.id))
              : header.column.getToggleSortingHandler()} type="button">
              <span title={t(fields[index]!.label)}>{flexRender(header.column.columnDef.header, header.getContext())}</span>
              {sorted !== false && <i className="ml-[5px] not-italic text-accent2">{sorted === "asc" ? "↑" : "↓"}</i>}
            </button>
            {columnHelp(header.column.columnDef.meta) !== null && <LabelHelp helpKey={columnHelp(header.column.columnDef.meta)!.help} iconOnly labelKey={columnHelp(header.column.columnDef.meta)!.label} t={t} />}
            <span className="column-grip absolute bottom-0 right-0 top-0 w-[7px] cursor-col-resize touch-none hover:bg-accent3 hover:opacity-50" onDoubleClick={() => fit(header.column.id, index)} onMouseDown={header.getResizeHandler()} onTouchStart={header.getResizeHandler()} />
          </div>
        })}
      </div>
      {rendered.length === 0
        ? searchPending
          ? <p aria-hidden="true" className="table-empty">{t("filter.searching")}</p>
          : request.phase === "pending"
            ? <div aria-hidden="true" data-testid="table-skeleton">
                  {Array.from({ length: SKELETON_ROWS }, (_, rowIndex) => <div className="flex h-row items-center border-b border-line" key={rowIndex} style={{ width: contentWidth }}>
                    {table.getVisibleLeafColumns().map((column, columnIndex) => <span className="px-[7px]" key={column.id} style={{ width: column.getSize() }}>
                      <span className="block h-2 animate-skeleton rounded-[3px] bg-s3 motion-reduce:animate-none" style={{ animationDelay: `${rowIndex * -90}ms`, width: `${45 + (rowIndex * 7 + columnIndex * 13) % 40}%` }} />
                    </span>)}
                  </div>)}
              </div>
            : searchRequest.phase === "error"
              ? <div aria-hidden="true" className="table-empty" />
              : request.phase === "error"
                ? <div aria-hidden="true" className="table-empty" />
                : <div className="table-empty flex flex-wrap items-center gap-2.5 !p-3">
                    {pattern === "" ? empty : <>
                      {noMatch ?? t("filter.none")}
                      {onPattern !== undefined && <button className="cursor-pointer rounded-[var(--radius-xs)] border-0 bg-s3 px-2 py-1 text-xs font-medium text-accent3 transition-colors hover:bg-s4" data-testid="table-clear-filter" onClick={() => onPattern("")} type="button">{t("filter.clear")}</button>}
                    </>}
                  </div>
        : <div className="relative" data-testid="virtual-body" style={{ height: virtualHeight, width: contentWidth }}>
          {virtual.getVirtualItems().map((item) => {
            const row = rendered[item.index]
            if (row === undefined) return null
            const key = rowKey(row.original)
            const visibleCells = row.getVisibleCells()
            const located = finding !== null && finding !== undefined && rowMatchesLocator(row.original, finding)
            const activeFinding = located ? finding : null
            return <div
              aria-label={rowLabel?.(row.original)}
              aria-selected={selectedKey === key}
              className={`entity-row absolute left-0 top-0 flex min-w-full bg-s1 even:bg-zebra aria-selected:bg-s4 aria-selected:shadow-[inset_2px_0_var(--color-accent)] focus-visible:outline focus-visible:outline-2 focus-visible:outline-accent [.process-table_&]:cursor-pointer [.process-table_&]:hover:bg-s3 ${onSelect === undefined ? "cursor-default" : "cursor-pointer hover:bg-s3"}${activeFinding === null ? "" : ` ${LOCATOR_ROW[activeFinding.kind]}`}`}
              data-locator-row={located || undefined}
              key={row.id}
              onClick={() => onSelect?.(row.original)}
              onKeyDown={(event) => {
                if (onSelect === undefined || (event.key !== "Enter" && event.key !== " ")) return
                event.preventDefault()
                onSelect(row.original)
              }}
              role="row"
              style={{ height: item.size, paddingRight: TABLE_END_GUTTER, transform: `translateY(${item.start}px)`, width: contentWidth }}
              tabIndex={onSelect === undefined ? undefined : 0}
            >
              {visibleCells.map((cell, index) => {
                const field = fields.find((candidate) => candidate.field === cell.column.id)
                const exact = activeFinding !== null && field !== undefined && locatorMatchesColumn(field, row.original.typeId, findingField ?? null)
                const stored = field === undefined ? null : value(row.original, field.field)
                const tone = field === undefined ? null : semanticValueTone(field.field, stored, field.rate, row.original)
                const toneText = tone === null || tone === "inactive" ? null : t(`pg.value.${tone}`)
                const group = columnGroup(cell.column.columnDef.meta)
                const firstInGroup = group && group !== columnGroup(visibleCells[index - 1]?.column.columnDef.meta)
                return <div aria-label={toneText === null || field === undefined ? undefined : `${toneText}: ${cellAriaValue(stored, field, locale, t)}`} className={`${sticky(cell.column.columnDef.meta, false)}${firstInGroup ? GROUP_CLASS : ""}${tone === null ? "" : ` value-tone-${tone} ${VALUE_TONE[tone] ?? ""}`}${exact ? ` locator-cell ${LOCATOR_CELL[activeFinding.kind] ?? ""}` : ""}`} data-field={field?.field} data-locator-cell={exact || undefined} data-value-tone={tone ?? undefined} key={cell.id} role="cell" style={{ left: pinnedLeft.get(cell.column.id), width: cell.column.getSize() }}>
                  {toneText !== null && <span aria-hidden="true" className="mr-[5px] h-2.5 flex-none border-l-2 border-current" />}
                  {flexRender(cell.column.columnDef.cell, cell.getContext())}
                </div>
              })}
            </div>
          })}
        </div>}
    </div>
    {selected && <InspectorRelatedPortal id="fields" identity={`fields:${selectedKey}`} label={t("table.fields")}>
      <dl className="record-fields">{allFields.map((field) => <div data-field={field.field} key={field.field}>
        <dt>{t(field.label)}</dt><dd>{renderField(field, selected, locale, t)}</dd>
      </div>)}</dl>
    </InspectorRelatedPortal>}
  </section>
}

const LOCATOR_ROW: Readonly<Record<string, string>> = {
  known_bad: "shadow-[inset_3px_0_var(--color-bad)] aria-selected:shadow-[inset_2px_0_var(--color-accent),inset_5px_0_var(--color-bad)]",
  spike: "shadow-[inset_3px_0_var(--color-warn)] aria-selected:shadow-[inset_2px_0_var(--color-accent),inset_5px_0_var(--color-warn)]",
}
const LOCATOR_CELL: Readonly<Record<string, string>> = {
  known_bad: "bg-[color-mix(in_srgb,var(--color-bad)_18%,transparent)] text-fg-hi [&_.entity-value]:text-fg-hi",
  spike: "bg-[color-mix(in_srgb,var(--color-warn)_12%,transparent)] text-fg-hi [&_.entity-value]:text-fg-hi",
}
const TABLE_END_GUTTER = 8
const VALUE_TONE: Readonly<Record<string, string>> = {
  good: "[&_.entity-value]:text-ok [&_.numeric-cell]:text-ok",
  warning: "[&_.entity-value]:text-warn [&_.numeric-cell]:text-warn",
  critical: "[&_.entity-value]:text-bad [&_.numeric-cell]:text-bad",
  inactive: "[&_.entity-value]:text-fg4 [&_.numeric-cell]:text-fg4",
}

export function nextServerOrder(current: TableOrder | undefined, column: string): TableOrder | null {
  if (current?.column !== column) return { column, descending: true }
  if (current.descending) return { column, descending: false }
  return null
}

export function filterTableRows(
  rows: readonly DataRow[],
  fields: readonly EntityColumn[],
  pattern: string,
  serverFiltered: boolean,
  surface?: SearchSurface,
): DataRow[] {
  if (serverFiltered) return [...rows]
  if (surface !== undefined) {
    const parsed = parseSearch(pattern, surface)
    if (!parsed.ok) return [...rows]
    return rows.filter((row) => rowMatchesSearch(row, parsed.query, surface))
  }
  const match = globMatcher(pattern)
  if (match === null) return [...rows]
  const searchable = fields.filter((field) => field.filterValue !== undefined || field.kind === undefined || field.kind === "text" || field.kind === "id")
  return rows.filter((row) => searchable.some((field) => {
    const text = field.filterValue === undefined ? rawText(value(row, field.field)) : field.filterValue(row)
    return text !== null && match(text)
  }))
}

export function locatorMatchesColumn(column: EntityColumn, typeId: string, findingField: string | null): boolean {
  const physical = typeof column.physicalField === "string"
    ? column.physicalField
    : column.physicalField?.[typeId] ?? column.field
  return findingField !== null && physical === findingField
}

const NUMERIC_KINDS = new Set(["number", "estimated_rows", "bytes", "kib", "milliseconds", "duration", "microseconds", "percent", "cores"])

export function unit(base: string, rate: boolean | undefined, perSecond = "/s"): string {
  return rate === true ? `${base}${perSecond}` : base
}

function Cell({ at, cell, field, kind = "text", locale, rate, t, valueScale }: { readonly at: number | null; readonly cell: Cell; readonly field: string; readonly kind?: EntityColumn["kind"]; readonly locale: Locale; readonly rate?: boolean | undefined; readonly t: Translate; readonly valueScale?: number | null | undefined }) {
  const time = useDisplayTime()
  if (cell === null) return <span className="text-fg-null">—</span>
  if (kind === "timestamp") {
    const timestamp = asNumber(cell)
    if (timestamp === null) return "—"
    const exact = time.timestamp(timestamp)
    return <time className="entity-value block w-full overflow-hidden text-ellipsis whitespace-nowrap" title={exact}>{at === null ? exact : humanDuration((at - timestamp) / 1_000, locale)}</time>
  }
  if (kind === "estimated_rows") return <EstimatedRows cell={cell} locale={locale} t={t} />
  const output = cellAriaValue(cell, { field, kind, ...(rate === undefined ? {} : { rate }), ...(valueScale === undefined ? {} : { valueScale }) }, locale, t)
  const className = `entity-value block w-full overflow-hidden text-ellipsis whitespace-nowrap${kind === "id" ? " text-fg2" : kind === "text" ? " text-fg" : ""}`
  const command = field === "query" ? /^\s*(SELECT|UPDATE|INSERT|DELETE|WITH|DISCARD|ALTER|COPY|BEGIN|COMMIT|SET|VACUUM|CALL)\b/i.exec(output)?.[0] : undefined
  return <span className={className} title={kind === "bytes" || kind === "text" ? output : undefined}>{command ? <><span className="sql-verb">{command}</span>{output.slice(command.length)}</> : output}</span>
}

export function cellAriaValue(cell: Cell, field: Pick<EntityColumn, "field" | "kind" | "rate" | "valueScale">, locale: Locale, t: Translate): string {
  const per = t("unit.per_second")
  if (cell === null) return "—"
  const number = asNumber(cell)
  const scaled = field.valueScale === null || field.valueScale !== undefined && number === null
    ? null
    : field.valueScale === undefined ? cell : number! * field.valueScale
  if (field.kind === "id") return identifier(cell)
  if (field.kind === "bytes") return humanBytes(scaled, locale, field.field.endsWith("_per_call") || field.field === "blocks_per_call" ? t("unit.per_call") : field.rate === true ? per : "")
  if (field.kind === "kib") return unit(humanBytes(asNumber(cell) === null ? null : asNumber(cell)! * 1024, locale), field.rate, per)
  if (field.kind === "milliseconds" || field.kind === "duration") return humanDuration(cell, locale, "milliseconds", durationSuffix(field, t))
  if (field.kind === "microseconds") return humanDuration(cell, locale, "microseconds", durationSuffix(field, t))
  if (field.kind === "percent") return humanPercent(cell, locale, field.rate === true ? per : "")
  if (field.kind === "cores") return humanCores(cell, locale, field.rate === true ? per : "")
  if (field.kind === "boolean") return cell === true ? locale === "ru" ? "да" : "true" : cell === false ? locale === "ru" ? "нет" : "false" : rawText(cell) ?? "—"
  if (field.kind === "estimated_rows") return estimatedRows(cell, locale, t)?.primary ?? "—"
  if (field.kind === "number") return measure(cell, locale, unit("", field.rate, per))
  return rawText(cell) ?? "—"
}

function durationSuffix(field: Pick<EntityColumn, "field" | "rate">, t: Translate): string {
  if (field.field.endsWith("_per_call")) return t("unit.per_call")
  return field.rate === true || field.field.endsWith("_per_second") ? t("unit.per_second") : ""
}

export function EstimatedRows({ cell, locale, t }: { readonly cell: Cell; readonly locale: Locale; readonly t: Translate }) {
  const rows = estimatedRows(cell, locale, t)
  return rows === null ? "—" : <span aria-label={rows.secondary ?? undefined} className="entity-value block w-full overflow-hidden text-ellipsis whitespace-nowrap" title={rows.secondary ?? undefined}>{rows.primary}</span>
}

export function tableSortColumn(field: EntityColumn, order: TableOrder | undefined, surface: SearchSurface | undefined): Pick<ColumnDef<DataRow>, "sortUndefined" | "sortingFn"> & { readonly accessorFn: (row: DataRow) => unknown } {
  const accessor = (row: DataRow) => field.sortValue === undefined ? sortable(value(row, field.field), field.kind) : field.sortValue(row)
  if (surface !== "pg_stat_activity") return {
    accessorFn: accessor,
    ...(field.sortValue === undefined ? {} : { sortUndefined: "last" }),
  }
  return {
    accessorFn: (row) => {
      const cell = accessor(row)
      return cell === null || (field.field === "client_addr" && cell === "") ? undefined : cell
    },
    // Numeric undefined ordering is reversed with DESC and preserves equal-value PID ties.
    sortUndefined: order?.descending === true ? -1 : 1,
    sortingFn: field.kind === "text" ? "textCaseSensitive" : "basic",
  }
}

function sortable(cell: Cell, kind: EntityColumn["kind"]): string | number | boolean | null {
  if (kind === "text") return rawText(cell)
  if (kind === "boolean") return typeof cell === "boolean" ? cell : rawText(cell)
  return asNumber(cell) ?? rawText(cell)
}

export function sticky(meta: unknown, head: boolean): string {
  const cell = meta as { readonly sticky?: boolean | string; readonly numeric?: boolean; readonly wide?: boolean } | undefined
  const box = "flex-none min-w-0 overflow-hidden border-b border-line px-[7px] [.process-table_&]:px-2"
  const pinned = cell?.sticky === true || typeof cell?.sticky === "string"
  const name = typeof cell?.sticky === "string" ? cell.sticky : ""
  return [
    box,
    head
      ? `entity-header-cell flex items-center font-sans text-xs font-medium text-fg3${pinned ? " bg-s2 z-40" : " relative"}`
      : "entity-cell flex h-full items-center font-mono text-xs tabular-nums text-fg2 [.process-table_&]:text-sm",
    cell?.numeric === true ? "align-right" : "",
    pinned ? "entity-sticky sticky left-0 z-[12] bg-inherit" : "",
    name,
    // Keep the PID column below the pinned command shadow.
    name === "sticky-command" ? "shadow-[5px_0_8px_var(--color-shadow-b)] max-[760px]:static max-[760px]:shadow-none" : "",
    pinned && cell?.wide === true ? "max-[520px]:static max-[520px]:shadow-none" : "",
  ].filter(Boolean).join(" ")
}

export function stickyOffsets(columns: readonly { readonly id: string; readonly size: number; readonly sticky: boolean }[]): ReadonlyMap<string, number> {
  const offsets = new Map<string, number>()
  let left = 0
  for (const column of columns) {
    if (!column.sticky) continue
    offsets.set(column.id, left)
    left += column.size
  }
  return offsets
}

function isSticky(meta: unknown): boolean {
  const value = meta as { readonly sticky?: boolean | string } | undefined
  return value?.sticky !== undefined && value.sticky !== false
}

function columnHelp(meta: unknown): { readonly help: string; readonly label: string } | null {
  const value = meta as { readonly help?: string; readonly label?: string } | undefined
  return value?.help === undefined || value.label === undefined ? null : { help: value.help, label: value.label }
}

function columnGroup(meta: unknown): string | undefined {
  const column = meta as Partial<EntityColumn> | undefined
  return column?.group
}

const GROUP_CLASS = " entity-col-first-in-group"

function defaultKey(row: DataRow): string {
  return `${row.segmentId}:${row.typeId}:${row.ordinal}`
}
