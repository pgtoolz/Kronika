# Tiles redesign of the web interface — implementation plan

Status: approved concept, implementation in progress · Branch `ui-tiles-redesign` (worktree
`../Kronika-tiles`) · December 2026

**Goal:** make the dense interface readable without making it sparser. Every zone becomes a
tile with its own header, tone and coloured edge; navigation gets three distinct forms instead
of one; charts, tables and maps read without zoom; and each zone chooses its representation from
the amount of data (empty / fits / overflows). Data, graphs, tabs, search, cursor and URL state stay.

**Design sources:** `docs/design/ui-tiles-real.html` (all pages on the real recording),
`ui-tiles-edges.html` (nine patterns), `ui-tiles-adaptive.html` (fit / overflow pairs),
`adaptive-layout-rules.md` (formal rules), screenshots `ui-tiles-*.png`; decision record
`.mnemo/kronika-26-ui-tiles-adaptive.md`.

**Approved contract:** no API or storage changes; the committed artifact
`bins/kronika-web/ui/kronika-ui.html.gz` is reproduced by `make ui-check`; all existing
`data-testid`s used by tests stay (new ones are added); the offline report (`KRONIKA_REPORT`)
keeps working; RU/EN dictionaries stay flat and deterministic.

## 1. Success criteria (measured, not judged)

| Criterion | Now (1.3.0) | Target |
|---|---|---|
| Panel vs chrome contrast | 1.10 : 1 | ≥ 1.20 : 1 (dark), ≥ 1.25 : 1 (light) |
| Separator visibility (`--color-line` on panel) | 1.08 : 1 (4% alpha) | ≥ 1.6 : 1 |
| Control border vs panel | 2.16 : 1 (`line2`) | ≥ 3 : 1 (`--color-ctrl`) |
| Text contrast on panel (muted labels) | 7.0 : 1 | ≥ 4.5 : 1 (unchanged floor) |
| Horizontal bars above the table (Processes) | 5 (nav, health, counters, cuts, search) | 1 section bar + tile headers |
| Chart series width | 1.25 px | 2 px, with grid, axis labels, legend names and cursor values |
| Table row height / cell font | 24 px / 12 px | 26 px (30 px when it fits) / 13 px mono, tabular |
| Rows visible at 1440×900 (Processes) | 20 | ≥ 10 compact (formula: C_COMPACT), no page scroll |
| Font sizes below 12 px on first screen | 24% of text nodes | 0 (axis 11.5 px allowed only for chart ticks) |
| Tabs with distinct visual forms per level | 1 | 3 (nav underline, section underline, list ▾ in tile header) |
| Adaptive switch explained to the user | — | reason chip on every adaptive zone |
| Tests | 70 UI test files green | all green + `adaptive.test.ts` + `tile.test.mjs` |
| Artifact | reproduced | reproduced and committed |

## 2. Diagnosis (numbers behind the redesign)

From `bins/kronika-web/ui/src/styles.css` and the live 1.3.0 demo at 1440×900:
`--color-bg #080c10`, `--color-s1 #111820` (1.10 : 1 to bg), `--color-s2 #19232e` (1.23 : 1),
`--color-line #ffffff0b` (blended 1.08 : 1), `--color-line2 #ffffff1c` (1.30 : 1),
`--text-xs 11px`, `--text-sm 12px`, `--spacing-row 24px`, series `stroke-width: 1.25`.
Live geometry: header 40 px, timeline shell 124 px, lens bar 34 px, activity block 28 px
(collapsed) to ~300 px, search 25 px, table area 650 px; 388 text nodes on the first screen,
77% at 12 px, 24% at 10–11 px; 109 buttons; no `role=tab` anywhere.

## 3. Inventory: every screen and state, and where it goes

| Screen / state | Source | Today | In the tile system |
|---|---|---|---|
| Top bar | `app.tsx` `<header className="topbar">` | logo, 4 source tabs, HourPicker, cursor clock, chart toggle, refresh, export, timezone, theme, locale, logout, MCP, help | 48 px; sources → underline nav (`nav.sources`); cursor ◀ ▶; hour ribbon (pattern 7) replaces the date text; icon buttons keep testids |
| Hour picker | `hour-picker.tsx` | popover calendar | unchanged behaviour; opens from the ribbon |
| Hour skeleton / error card | `hour-skeleton.tsx`, `StateCard` | full-area placeholders | same, on chrome background |
| Host | `system-view.tsx` (2191 lines) | Resource summary + sections Container / Network / Host, each rows of 3 sparklines 10 px | zone of spark tiles (`SparkTile`), ≤ K_TILES expanded, unrecorded groups one shelf line; recorded-section count from `metadata.availableSections` |
| Processes · chart | `timeline.tsx` | health strip (11 cells), uPlot chart, two lanes | `VitalsTile` (2-column list, Health 20 px) + `ChartTile` (legend with series names and values at cursor, grid 25/50/75/100, 2 px series, threshold and cursor labels, lanes «Журнал / Пороги» per minute) |
| Processes · lens bar | `app.tsx` `.lensbar` + `ProcessSummary` | 5 pill tabs + counters | `SectionBar`: title «Процессы», underline tabs (testids `lens-*` kept), counters right |
| Processes · activity | `activity.tsx` `ActivityLedger` | title + 6 cut tabs + Global/Per row + heatmap + overlay | `ActivityTile`: cuts as segmented control in the header (testids kept), legend, 36–60 columns, «За час / Сейчас» columns; overlay dialog becomes tile expand ⤢ |
| Processes · table | `process-table.tsx`, `use-table.tsx` | search row + virtual table 24 px | `TableTile`: search + Lens ▾ + count in header; column groups; sticky PID/Command when columns overflow; adaptive fit/overflow/groups/cards |
| Processes · context bar | `entity-table.tsx` status/context rows | extra bar | moves into `TableTile` header (chips with × ) |
| PostgreSQL · tabs | `postgres-view.tsx` SECTIONS | 9 pill tabs | section bar underline tabs (9 fit at 1440; at ≤1024 → list ▾) |
| PostgreSQL · Overview | `postgres-overview.tsx` | settings chips + vitals bands with sparklines | `ParamsTile` (kv), `SparkTile` per band, `MarksTile` (threshold marks per minute from findings), empty tiles for unrecorded sections |
| PostgreSQL · Activity | `postgres-view.tsx` activity | System/Idle pills + table | seg control in `TableTile` header; `BarsTile` by database / application / backend type (client-side counts of loaded rows) |
| PostgreSQL · Vacuum, Locks | `postgres-vacuum.ts`, `postgres-locks.ts` | progress table / lock tree | `TableTile` tree variant (indent inside sticky Command, child badges); empty state when 0 rows |
| PostgreSQL · Statements / Plans | `postgres-view.tsx` + `inspector.tsx` | activity ×12 + lens bar ×5 + legend + table + inspector dock | `ActivityTile` (12 columns), Lens ▾, value legend in tile header; `DetailColumn` (pattern 4) on ≥1280 px |
| PostgreSQL · Databases / Tables / Indexes | `postgres-relations-view.tsx` | activity + level + lens + table | `ActivityTile` + `TableTile` with Lens and level lists ▾ |
| Events | `events-view.tsx`, `events-console.tsx` | digest tiles, metric marks, log chips, notable groups, search, table | `EventsTile` in the top row of every page; Events page: `MarksTile` + `JournalTile` (per minute) + `TableTile` two panes (groups | minutes); adaptive list/minutes by group count |
| Inspector dock | `inspector.tsx`, `detail*.tsx` | right dock with tabs Detail/Chart/Plans, resizable, overlay on narrow | `DetailColumn`: one scrolling panel with sections, Esc/✕ returns events; on ≤1279 px stays a dock |
| Export dialog | `export-dialog.tsx` | modal | unchanged; styled as a modal tile (edge violet) |
| Help panel | `help.tsx` | fixed aside 430 px | unchanged; styled as a tile (header with edge) |
| Login | `login.tsx` | centred card | centred tile |
| MCP connect | `mcp-connect.tsx` | popover/dialog | unchanged |
| Mobile controls | `mobile-controls.tsx` (<760 px) | floating buttons | become shelf entries; order of zones per pattern 9 |
| Offline support page | `report-support` | static | unchanged |

## 4. Design tokens

New variables are added next to the existing ones; old variables keep their values until the
last step, then are remapped so that untouched components inherit the new palette.

| Token | Dark | Light | Rule |
|---|---|---|---|
| `--color-chrome` (page background between tiles) | `#060809` | `#dde3ea` | visible only in 8 px gaps |
| `--color-panel` (tile) | `#18202a` | `#ffffff` | ≥ 1.20 : 1 to chrome |
| `--color-panel2` (zebra, secondary) | `#111820` | `#f3f6f9` | 1.09–1.16 : 1 to panel |
| `--color-head` (tile header) | `#212b37` | `#e8edf3` | ≥ 1.10 : 1 to panel |
| `--color-line` (row separators) | `#37434f` | `#c0c9d3` | ≥ 1.6 : 1 to panel |
| `--color-ctrl` (control borders) | `#5e6c7b` | `#74808e` | ≥ 3 : 1 to panel |
| `--color-fg`, `--color-fg2`, `--color-fg3`, `--color-fg4` | existing, unchanged in S1–S12 (already ≥ 4.5 : 1 for fg3) | | remapped to the new palette only in S13 if a measured gap appears |
| `--color-acc`, `--color-acc2` | `#5aa9ff`, `#f0a23c` | `#1f6fd6`, `#c26a05` | series 1 and 2, links |
| `--color-violet` | `#b49bff` | `#6d5bd0` | detail edge; `--color-ok` / `--color-warn` / `--color-bad` exist already and stay |
| `--tile-edge` | 3 px | | left border width; colour by tile kind: state ok, chart acc, activity acc2, events bad, table/data ctrl, detail violet |
| `--h-top` / `--h-sec` / `--h-reason` / `--h-th` / `--h-ch` | 48 / 34 / 28 / 28 / 34 px | | see adaptive-layout-rules.md |
| `--row-roomy` / `--row-compact` / `--row-spark` | 30 / 26 / 30 px | | |
| `--fs-num` (tabular numbers) | 13 px mono | | replaces 12 px mono in cells |
| `--fs-label` | 12 px sans 600 | | uppercase only for tile headers |

Focus: `:focus-visible` outline 2 px `--color-acc`, offset 1 px on every control. No motion
except the existing 120 ms expand. Zebra only inside tables. Colour is never the only carrier of
meaning: every status chip has a glyph (✕ ▲ ○ ✓) and text.

## 5. Layout templates

```
Top bar 48 · [logo][nav sources][ribbon 300 + cursor ◀ ▶][actions]
Section bar 34 · [title][L2 tabs][counters][⤢]
Reason row 28 · [⟲ measure ≤|> threshold → variant · override]   (only when a zone is adaptive)
Grid (1440×900): columns 330px 1fr 1fr 350px; rows H_TOP_ROW 196 / H_MID 224–230 / 1fr / shelf auto
Processes:  "vitals chart chart ev" / "act act ev2" / "tbl tbl tbl" / "shelf shelf shelf"  (ev2 = same events tile spanning)
Host:       "vitals chart chart ev" / "cpu cpu mem mem" / "psi psi fs fs" / "shelf shelf shelf shelf"
PostgreSQL: "vitals chart chart ev" / mid (2–3 tiles) / "tbl tbl tbl tbl" / shelf
Events:     "vitals chart chart ev" / "marks marks journal journal" / "tbl tbl tbl tbl"
Short viewport (H_TBL_MAX < 166): template "tall" — body scrolls, H_TBL = 2·166.
≤1024: two columns (vitals 300 | chart), middle full width, table full width, events on shelf.
≤760: one column; existing `MobileControls` become shelf entries; heat map columns stay 1fr.
```

## 6. Components (new files in `bins/kronika-web/ui/src/`)

| Component | File | Props | Absorbs | Tests |
|---|---|---|---|---|
| `Tile` | `tile.tsx` | `kind: state\|chart\|activity\|events\|table\|data\|detail`, `title`, `sub?`, `actions?`, `collapsed?`, `onToggle?`, `expandable?`, `testid?` | — | `tile.test.mjs`: renders header, edge class, collapsed header keeps title + value, `aria-expanded` |
| `SectionBar` | `section-bar.tsx` | `title`, `tabs?`, `counters?`, `reason?` | `.lensbar` + `ProcessSummary` + PG tabs row | `lens-*` testids preserved; `section-bar.test.mjs` |
| `ReasonChip` | `reason-chip.tsx` | `measure`, `op`, `threshold`, `variant`, `overrideLabel`, `onOverride` | — | `reason-chip.test.mjs` text format |
| `VitalsTile` | `vitals-tile.tsx` | health cells (existing `data.health`) | health strip cells | existing `health` testids preserved |
| `ChartTile` | `chart-tile.tsx` | wraps `Timeline` chart + lanes; legend from series + cursor values | chart shell | `series-chart.test.mjs`, `uplot-chart.test.mjs` extended (stroke 2, grid, axis font) |
| `ActivityTile` | wraps `ActivityLedger` | cuts, legend, scale toggle in header | `.activity-block` header | `activity-*.test.mjs` |
| `TableTile` | `table-tile.tsx` | search, lens list, count, column groups, sticky, variant | search row, context bar, lens bar for tables | `entity-table` tests + new `table-tile.test.mjs` |
| `ShelfTile` | `shelf-tile.tsx` | items `{title, value?, kind, onClick}` | — | `shelf-tile.test.mjs` |
| `EventsTile` | `events-tile.tsx` | last N findings before cursor grouped by minute/type | events digest (page-level copy) | `events-runtime.test.mjs` extended |
| `SparkTile` | `spark-tile.tsx` | rows `{key, name, fmt}`; now / min·max·mean / line 1.75 px | SystemView rows, overview bands | `system-view.test.mjs` |
| `DetailColumn` | `detail-column.tsx` | existing `Inspector` content without tabs | inspector dock on wide screens | `detail*.test.mjs`, `postgres-responsive.test.mjs` |
| `EmptyState` | `empty-state.tsx` | `title`, `message`, `note` | — | `empty-state.test.mjs` |
| `HourRibbon` | `hour-ribbon.tsx` | 24 cells, recorded minutes, current hour | date text in top bar | `hour-picker.test.mjs` extended |
| `adaptive` | `adaptive.ts` | pure functions and constants | — | `adaptive.test.ts` (values from adaptive-layout-rules.md §3, §7) |

DOM sketch of a tile (class names are new; Tailwind utilities are not used for structure):

```html
<section class="tile tile--chart" data-testid="tile-chart" aria-labelledby="tile-chart-title">
  <header class="tile__head"><span id="tile-chart-title" class="tile__title">CPU, %</span>
    <span class="tile__sub">15:37:22–16:12:19 UTC</span><span class="tile__spacer"></span>
    <div class="tile__legend">…</div><button class="tile__expand" aria-label="Развернуть">⤢</button></header>
  <div class="tile__body">…</div>
</section>
```

## 7. Adaptive rules (implemented in `adaptive.ts`)

Constants and formulas exactly as in `docs/design/adaptive-layout-rules.md`. Exports:
`GEOMETRY`, `derive(viewport, template)`, `tableVariant(n, g, override)`, `columnsVariant(widths, wTile, lens)`,
`eventsVariant(n, g, override)`, `chartVariant(series, override)`, `tilesVariant(k, u, g, priority, override)`,
`mapVariant(m, override)`, `hourVariant(minutes)`, `parseViewOverrides(search)`, `encodeViewOverrides(overrides)`.
Unit tests must assert the table in §3 of the rules document (1440×900 → C_ROOMY 7, K_CARDS 6,
K_GROUP 32, K_TILES 6; 1920×1080 → 13 / 8 / 60 / 8; 1366×768 → tall template) and the worked
examples in §7 on the real recording (5 → fit, 41 → overflow, 263 → groups, 2 → cards, 2 → list,
567 → minutes, min = max → flat, k = 4 / u = 5 → all + one shelf line).

Inputs and where they come from (no API change):
`N` — `use-table` total (`Loaded k of n`); `N_groups` — the activity map rows (`ActivityLedger`
already receives grouped rows with totals); `n_g` — `data.findings` grouped by `type_id`;
series `points/min/max` — chart statistics already computed for the legend; `k` — `metadata.availableSections`;
`m` — activity map row count; `minutes_h` — `hour.availableHours` / segment bounds; `w_i` — `column-size.ts`.

## 8. URL and state

New optional params, parsed in `address.ts`: `view.table=flat|cards|groups`,
`view.events=list|minutes`, `view.chart=line|flat|points`, `view.tiles=all|shelf`,
`view.map=groups|objects`, `view.reset=1`. They override automatic variants for the current
section, survive cursor changes, and are cleared by `view.reset` or by switching sections.
Keyboard: `Esc` closes the detail column (returns events); `⤢` is a button with `aria-expanded`.

## 9. i18n keys (added to both `ru.yaml` and `en.yaml`, flat, quoted)

`tile.state`, `tile.chart`, `tile.activity`, `tile.events`, `tile.table`, `tile.detail`,
`tile.collapsed`, `tile.expand`, `tile.collapse`, `shelf.label`, `shelf.not_recorded`,
`reason.auto`, `reason.manual`, `reason.override.table`, `reason.override.events`,
`reason.override.chart`, `reason.override.tiles`, `view.fit`, `view.overflow`, `view.groups`,
`view.cards`, `view.list`, `view.minutes`, `view.flat`, `view.points`, `view.all`, `view.shelf`,
`empty.no_data`, `empty.recorded_sections`, `hour.ribbon.label`. English and Russian labels
follow the mockups; `i18n.test.mjs` checks parity and deterministic ordering.

## 10. Tests

| Step | Unit tests to add / change | Browser tests |
|---|---|---|
| S1 tokens + `Tile` | add `tile.test.mjs`; `help.test.mjs` source assertions unchanged | production-artifact smoke still green |
| S2 section bar | `section-bar.test.mjs`; update tests that query `.lensbar` or `ProcessSummary` roots (`process-table.test.mjs`, `system-view.test.mjs`) | `safari-compat.browser.mjs` (tab focus order) |
| S3 chart tile | extend `uplot-chart.test.mjs` (stroke width 2, grid counts, axis font 11.5), `series-chart.test.mjs`, `timeline.test.mjs` | `production-artifact.browser.mjs` canvas attach |
| S4 activity tile | `activity-*.test.mjs` (header controls), `heatmap.test.ts` | — |
| S5 table tile | `entity-table.test.mjs`, `use-table.test.mjs`, new `table-tile.test.mjs` (column groups, sticky offsets) | `postgres-responsive.test.mjs`, detail dock viewport test |
| S6 adaptive | new `adaptive.test.ts`; `address.test.ts` (view params); `i18n.test.mjs` | — |
| S6 reason chip | new `reason-chip.test.mjs` | — |
| S7 Host tiles | `system-view.test.mjs`, `cgroup-device.test.mjs` | — |
| S8 PostgreSQL tiles | `postgres-overview.test.mjs`, `postgres-vitals.test.mjs`, `postgres.test.mjs` | `test:browser:pg-detail-viewport` |
| S9 shelf | new `shelf-tile.test.mjs`; `system-view.test.mjs` | — |
| S10 detail column | `detail-responsive.test.mjs`, `postgres-responsive.test.mjs`, `touch-resize.test.mjs` | `safari-compat.browser.mjs` |
| S11 hour ribbon | `hour-picker.test.mjs` | — |
| S12 narrow screens | `compact-controls.test.mjs`, `mobile-input.test.mjs`, `viewport.test.mjs` | `production-artifact.browser.mjs` at 1024 and 390 |
| S13 finish | `make check` | `make ui-browser-check` |

Commands (from the worktree, after `make ui-install`):
`npm --prefix bins/kronika-web/ui run typecheck`, `npm --prefix bins/kronika-web/ui test`,
`make ui-check`, `make ui-browser-check`, `make check`.

## 11. Steps (each commit is green on its own)

- [x] **S0 Baseline.** Worktree `../Kronika-tiles`, `make ui-install`, `make ui-check` passes on `main`: 637 tests, typecheck, artifact reproduced (kronika-ui raw 1600180 / gzip 532059; report shell raw 1563150 / gzip 522034).
- Convention: `make ui-browser-check` locally needs `KRONIKA_CHROMIUM_CHANNEL=chrome` (pinned headless shell download stalls); a real-data demo is built with a cargo shim (`/tmp/cargoshim`) because `build.mjs --fixture-output` calls a cargo test that no longer exists.
- [x] **S1 Tokens and `Tile`.** Commits 0e22aa3, 7053659: tokens (§4), tile CSS, `tile.tsx`, `tile.test.mjs`, i18n keys; 641 tests; artifacts rebuilt. Convention found: tests of hook-using components bundle with `external: ["react"]` (CJS) because `importModule` would bundle a second React copy.
- [x] **S2 Top bar and `SectionBar`.** Commits 9f94954, 5982c93 (643 tests). Browser-test selectors updated; `make ui-browser-check` green (Chromium via system Chrome channel, WebKit). Top bar 48 px, underline nav, `SectionBar` replaces `.lensbar` + `ProcessSummary` on Processes and the PG tabs row; testids preserved; grid container (`.s-grid` templates) introduced around Processes.
- [x] **S3 `VitalsTile` + `ChartTile`.** Commits a25cdb8, 65ccb2d, bc07a0f (646 tests). Timeline `preview` presentation renders two tiles; UPlotChart gained `seriesWidth`, `axisFontSize`, `grid`; threshold line + label clipped to the plot. Verified on the real-hour demo (`docs/design/impl/branch-s3-*.png`). Health strip → vitals tile; chart → tile with legend, grid, 2 px series, labelled threshold and cursor; lanes per minute.
- [x] **S4 `ActivityTile`.** Commits 94e18ea, 4ff9b8c (650 tests). Tile gained `headExtra`, `className`, `label` and `title: string | ReactNode`; the toggle is the tile title; legacy first-button rule scoped to non-tile blocks; compact sizes 19/15 px exclude the maximised overlay. Column ticks and a heat legend were dropped from S4 (no per-column labels exist today; legend deferred). Verified on the real-hour demo with a generated CPU-time heatmap (`/tmp/add-heatmaps.py`): `docs/design/impl/branch-s4-processes-1440.png`. Cuts, legend and scale toggle in the header; row 19 px, cells 15 px; column ticks every 5 minutes.
- [x] **S5 `TableTile`.** Commits 88ddcfa, c4d6b86 (652 tests). Rows 26 px everywhere (ROW_PX, --spacing-row, entityRowHeight consumers, request maths); two-line header 34 px with group prefixes (CPU · Wait · Context switches · General) via a local `columnGroup(meta)` reader and `entity-col-first-in-group` borders; search row styled as the tile header on desktop only (`min-height`, mobile overlay untouched); table container tile look. Column ticks/Lens ▾ in the table header: not for Processes (lens = SectionBar L2 tabs). **UI raw byte budget raised 1_610_000 → 1_720_000** in `scripts/build.mjs` (gzip 534 KB of 560 KB). Verified: `docs/design/impl/branch-s5-processes-1440.png`. Search + Lens ▾ + count in header; column groups `th[data-g]`; zebra; 26 px rows; sticky first two columns when `columnsVariant = lens`.
- [x] **S6 `adaptive.ts`, `ReasonChip`, first applications.** Commits c8d92c7, 1702afa, 4339c10, d6078dc, db6275d, c4d0210, 21d2631 (hooks regression fix + `hooks-order` guard), e7cc4b2, 7dffbdb, 23e87e4, 32dc74a (visual passes S6d/S6e), 6c175fa, 86f5523 (grid floor); 700 tests. As built: table fit/overflow/cards with URL `view.*` overrides in app state; events list/minutes chip; chart flat → collapsed tile that shrinks the row; column group label once; hour axis 15-min grid. Deferred to a follow-up PR: grouped table rows (virtualiser), events list/minutes rendering driven by the chip.
- [x] **S7 Host.** Commits 346580e, fd18fa8. As built (deviation from `SparkTile` rows): USE table as a data tile, readable cells (value · qualifier · 2 px sparkline), segmented metric chips in the expanded group, «Not recorded this hour: …» line instead of silently hidden resources (`partitionResources`).
- [x] **S8 PostgreSQL pages (a, b).** Commits 1c6e4d7, 939350d, 64e9056, f1d2b66: overview bands → tiles with aligned label/value/sparkline/reading grid, passport tile, lens bars as tile heads, activity ledgers as tiles in every state, Events marks/console tiles, Vacuum/Locks search bands, ReasonChip without live-region role, 44 px touch targets for lens buttons. Deferred: `ParamsTile`, `MarksTile`, `BarsTile`, Locks/Vacuum tree variant.
- [ ] **S9 `ShelfTile`** — deferred to a follow-up PR (the Host not-recorded line and the collapsed activity tile cover the recorded/unrecorded case).
- [x] **S10 `DetailColumn`.** As built (e6a8955, 96c492e, 86c12b7): the inspector was already a right flex column (360 px) with a bottom dock on phones, so the step became its tile treatment (violet edge) plus a real fix — detail labels sat inside hover-only `.label-help` and were invisible on desktop (also on main); now label + iconOnly help.
- [ ] **S11 `HourRibbon`** — not built: the approved mockups carry no ribbon; the chart itself shows recorded ranges as bands and a threshold-crossing strip (`threshold-strip`) under it (96c492e).
- [x] **S12 Narrow templates.** As built (86c12b7): ≤1024 one-column workspace grid and the events tile hidden; ≤760 the workspace scrolls with stacked timeline tiles (state, chart at 168 px), one-column lanes, 60 vh table with its own scroll; S6f table floor 140 px and shrinkable timeline for short viewports.
- [x] **S13 Finish.** Commits after S12: 244b8eb, docs/changelog.  Rebuild artifact (`make ui-build`), `make check`, `make ui-browser-check`, update `docs/images/*.png`, changelog entries (EN/RU), PR description with before/after screenshots on the fixture demo (`node scripts/build.mjs --fixture-output`).

## 12. Risks and mitigations

| Risk | Mitigation |
|---|---|
| Source-contract tests break on restructuring | each step lists the tests to update; testids are preserved before classes change |
| Committed artifact drift | every step ends with `make ui-build` (rebuilds `bins/kronika-web/ui/kronika-ui.html.gz` and `crates/kronika-report/assets/kronika-report-shell.html.gz`), then `make ui-check`, then both artifacts are committed together with the sources |
| Offline report regressions (WASM shell shares CSS tokens) | run `make report-assets-check` after S1 and S13 |
| Height budget at 1366×768 | tall template rule in `adaptive.ts`; covered by `adaptive.test.ts` |
| Small-model workers miss conventions | briefs carry exact files, class names, test names and commands; reviewer checks with `make ui-check` |
| Scope creep into inspector internals | S10 is last and separable; PR stays mergeable after S9 |

## 13. Decisions (so nothing is left unaccounted)

- D1 No API/storage changes; counts come from already-loaded data.
- D2 Density is kept by choosing representations, not by shrinking type (12–13 px floor).
- D3 Thresholds are formulas of geometry (`adaptive-layout-rules.md`), never per-page constants.
- D4 Every adaptive switch is visible (reason chip) and overridable (URL).
- D5 Unrecorded sections are shown as empty tiles, never hidden.
- D6 Testids are the contract with tests; class names may change.
- D7 Tile edges: state green, chart blue, activity amber, events red, table grey, detail violet.
- D8 Events tile appears in the top row of every page (same findings data as the Events page).
- D9 Inspector becomes a column only at ≥1280 px; dock behaviour is otherwise unchanged.
- D10 Dialogs (export, help, login, MCP) keep behaviour; only tokens and headers change.
- D11 The hour ribbon replaces the date text in the top bar; the picker popover is unchanged.
- D12 Documentation: this plan, `adaptive-layout-rules.md`, changelog EN/RU, README screenshots.
