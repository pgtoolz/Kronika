# Changelog

[Русская версия](changelog.ru.md)

## [1.6.0](https://github.com/pgtoolz/Kronika/releases/tag/v1.6.0)

### S3 and Google Cloud Storage

- The collector can upload closed ZMS files in the background. Archiving is off by default. Local rotation never waits for uploads, so a prolonged outage can leave gaps in the archive.
- Web can read local recordings, an archive or both. It downloads missing files on demand for browsing, MCP queries and HTML exports. Local files and the disk cache remain available offline, even after a restart.
- The calendar shows where each hour is stored. For slow downloads, Web shows progress and lets you cancel or retry.
- The new `kronika-archive` crate can rebuild a lost catalog from the ZMS files still in the bucket.

### Web interface

- You can resize the bottom Inspector. It remembers its height and keeps the selected tab when you switch rows.
- Chart labels no longer overlap. Disk charts show device names instead of numeric IDs.
- You can retry a failed hour load and close a stalled export dialog. Going back to a URL without `at` resumes following the latest data.

## [1.5.0](https://github.com/pgtoolz/Kronika/releases/tag/v1.5.0)

### MCP

- Four new read-only tools: `kronika_find_os` (snapshots of every recorded Linux section, including topology, users and cgroup mappings), `kronika_metric_series` (numeric points and timed peaks and minima for Linux metrics and 25 dashboard lanes), `kronika_get_query_text` and `kronika_get_plan_text` (SQL and plans by ID with every match, source context and the VADV statement key). All tools carry read-only annotations.
- Fixed table and index rows dropping maintenance timestamps, tablespaces and access methods. Index rows at `group: object` include the recorded `indexdef`. Filter predicates are planned before scanning.
- PostgreSQL finders return SQL or plan text inline when the row has no usable ID; event occurrences carry their recorded `ts`; row detail exposes `raw_counters` and `sample_from` next to the existing rate fields.
- `kronika_list_recorded_sections` returns `source` per section, `filter_aliases` (name, accepted aliases, kind, unit and the metric a quantity maps to) and `derived_metrics` for reduced sections.
- Every refusal names its cause: window width in seconds, labels on `timeline`, unknown lanes with the list, non-label columns, invalid identifier values.
- `tools/list` is 52 KB on the wire, down from 119 KB: shared definitions are inlined, the common input contract is stated once in `initialize.instructions`, and finder output schemas are envelopes pointing at the section catalog.

## [1.4.0](https://github.com/pgtoolz/Kronika/releases/tag/v1.4.0)

### Web interface

- Host, Processes, PostgreSQL and Events share a timeline. Switching sections keeps the selected metric and cursor. Compare up to three metrics over an hour or a five-minute interval, each with its own scale.
- Timeline marks use fixed five-minute intervals, so resizing the chart no longer changes the counts. Events separates diagnostic signals from journal entries. A Deadlocks mark opens the matching log entry when the database and sample interval identify a single match.
- Tables: 26 px rows, one column-group label per group, record cards for a handful of rows, a reason chip that explains every automatic layout choice, and `view.*` URL overrides (`view.table=cards|flat`, `view.chart=flat`, `view.events=minutes|list`, `view.map=groups|objects`, `view.reset=1`).
- Switch between key columns and all columns, inspect every field, and dock the inspector below the table or on the right. The process activity map opens on demand.
- If a query from Activity is missing from the latest completed Statements interval, you can step to the next snapshot without losing the query ID filter or the selected metric.

## [1.2.4](https://github.com/pgtoolz/Kronika/releases/tag/v1.2.4)

- Fixed sorting in PostgreSQL Activity.
- Added a Disk timeline showing the busiest device, its queue depth and history.
- Added a Locks timeline showing lock waits and blocking graphs.

## [1.2.3](https://github.com/pgtoolz/Kronika/releases/tag/v1.2.3)

- Fixed native PgBouncer journal messages being dropped. Exported wrapper timestamps and PIDs are retained. Messages without a severity use LOG.

## [1.2.2](https://github.com/pgtoolz/Kronika/releases/tag/v1.2.2)

- Fixed PostgreSQL log collection stopping on messages without a prefix or a usable timestamp. Recognized messages without a usable timestamp are saved with the read time.
- PgBouncer logs retain unlisted warnings, errors and lifecycle messages, with PID, connection side, port and age. Routine connection chatter is omitted. Text journalctl/syslog wrappers are supported.

## [1.2.1](https://github.com/pgtoolz/Kronika/releases/tag/v1.2.1)

- Fixed refresh when returning to a tab after the selected hour ends.
- Fixed manual and automatic refresh of Activity heatmaps.
- Cgroup collection runs only in containers with cgroup v2.
- When the kernel reports PSI as unsupported, the collector warns once and stops PSI reads until restart.
- The web server shows all sources by default.

## [1.2.0](https://github.com/pgtoolz/Kronika/releases/tag/v1.2.0)

### Collection and configuration

- Collector, web, dump, report and the development demo now use clap for command-line parsing, short `-h` help and detailed `--help`. Collector, web and demo options override their environment settings. Collector storage limits accept sizes such as `64MiB` and `10GB`; plain byte counts still work. Decimal suffixes use powers of 1000, IEC suffixes powers of 1024.
- PostgreSQL source groups have independent intervals. Defaults are 30 seconds for server counters/settings, 10 seconds for activity/lock waits/VACUUM progress, 5 seconds during detected lock waits, and 300 seconds for statements/plans and tables/indexes. See [collector configuration](bins/kronika-collector/README.md#collection-intervals).
- Collector and web use two Tokio worker threads. The musl collector disables jemalloc transparent huge pages by default.

**Upgrade:** `KRONIKA_PG_INTERVAL_S` now controls only server counters/settings (`--pg-instance-interval-s`). To configure activity or statements/plans, use `KRONIKA_PG_ACTIVITY_INTERVAL_S` / `--pg-activity-interval-s` and `KRONIKA_PG_STATEMENTS_INTERVAL_S` / `--pg-statements-interval-s`. The statements/plans interval has a 300-second minimum and starts when their PostgreSQL collection pass finishes; `SIGUSR2` cannot bypass it.

### Browser and reports

- Cursor arrows follow recorded samples for the current screen, across segment boundaries, with at least one second between steps. Screen snapshots select the latest observation at or before the cursor, including overlapping segments. This works in web and offline reports; the API adds [`/api/snapshot/neighbor`](bins/kronika-web/README.md#endpoints).
- Statements and Plans heatmaps use 12 columns per hour, matching the five-minute columns in Tables and Indexes. Nearest samples outside the range can complete edge columns. Edge lookups and counter gaps are limited to 15 minutes; longer gaps contribute no rate. Valid zero differences remain zero, and ranking totals still use only in-range endpoints. See [heatmap timing](docs/metrics-time.md#heatmaps).
- Browser API caches distinguish serving builds. Help shows the served version and, when available, its build commit.
- Refresh recovers stalled requests without cancelling streams that keep receiving data; cancelled responses cannot replace the current view. Snapshot loading can recover, and the timeline distinguishes loading, errors and empty data. Fixed chart initialization before its container has a measurable size.

### Libraries and builds

- Moved reusable source acquisition into `kronika-source-os` and `kronika-source-pg`, report queries/generation into `kronika-report`, and recording extraction into `kronika-slice`. CLI and server responsibilities remain in the applications. See [library boundaries](crates/README.md).
- Report asset generation uses pinned Rust, wasm-bindgen and Clang versions on a canonical Linux host, with reproducibility checks for embedded HTML and WebAssembly.

**Source builds:** use `cargo build -p kronika-report-cli` for the report executable. The binary remains `kronika-report`; the Cargo package `kronika-report` now contains the shared library.

## [1.1.2](https://github.com/pgtoolz/Kronika/releases/tag/v1.1.2)

- Fixed PostgreSQL event timestamps when the server and collector use different time zones.
- The collector skips PostgreSQL log events older than 15 minutes. Set `KRONIKA_PG_LOG_MAX_LAG_S` to change the limit.

## [1.1.1](https://github.com/pgtoolz/Kronika/releases/tag/v1.1.1)

- Web authentication is now optional.
- Removed `KRONIKA_WEB_AUTH`.

## [1.1.0](https://github.com/pgtoolz/Kronika/releases/tag/v1.1.0)

- Added `KRONIKA_PG_DSN` for the PostgreSQL connection string. To collect from several servers, run `kronika-collector` for each server with its own `KRONIKA_PG_DSN` and a separate `KRONIKA_STORAGE_DIR`.
- Collectors close ZMS files on a schedule with a random time offset. The offset survives restarts; closes can still coincide.

Move the first connection string from `KRONIKA_PG_DSNS` to `KRONIKA_PG_DSN` and remove the old variable. Support for `KRONIKA_PG_DSNS` will be removed.

### Other changes

- Added `KRONIKA_COLLECTOR_MODE=postgresql` to collect PostgreSQL data from a local or remote server without Linux metrics. The `local` mode collects Linux metrics from the same VM or pod and, optionally, PostgreSQL. See [collector configuration](bins/kronika-collector/README.md).
- The collector now records all visible, accessible cgroup v2 groups. CPU, Memory, I/O and Tasks tables show them with search, sorting and history. Groups stay separate; limits distinguish unlimited from unavailable. Older recordings remain readable.
- Fixed reading of PostgreSQL 12 and older `pg_stat_statements` layouts without requesting absent fields. Activity metrics unsupported by the recording are hidden.
- Fixed Activity heatmaps in partial-hour HTML reports to stay within their recorded time window. Cell clicks and row navigation select the corresponding recorded interval instead of jumping to the report start.

## [1.0.1](https://github.com/pgtoolz/Kronika/releases/tag/v1.0.1) — 2026-09-06

- Clarify installation and startup in English and Russian, including local PostgreSQL setup and which machine supplies Linux measurements with a remote PostgreSQL connection.

## [1.0.0](https://github.com/pgtoolz/Kronika/releases/tag/v1.0.0) — 2026-09-06

- Initial release: Linux and PostgreSQL recording, web inspection and self-contained offline HTML reports. Static Linux archives for x86-64 and ARM64 include the collector, web server, dump and report tools.
