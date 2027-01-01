# Kronika

[Русская версия](README.ru.md)

Kronika records Linux metrics, PostgreSQL statistics, query plans and events
from PostgreSQL/PgBouncer logs. The collector runs on the monitored Linux machine
or records only PostgreSQL data from a local or remote server. The web interface
shows resource use, processes, queries and locks during a selected hour,
and how they changed over time.

![Process CPU activity and the process snapshot for a recorded hour](docs/images/processes.png)

[Open the interactive demo](https://pgtoolz.github.io/Kronika/) ·
[Download the offline HTML report (1.6.0)](https://github.com/pgtoolz/Kronika/releases/download/v1.6.0/kronika-v1.6.0.html) ·
[SHA-256](https://github.com/pgtoolz/Kronika/releases/download/v1.6.0/kronika-v1.6.0.html.sha256)

A recorded hour, 21 September 2026, 08:59:46–09:59:46 UTC:
[Processes](https://pgtoolz.github.io/Kronika/?at=1789984000000000&view=processes&lens=cpu&lane=cg_cpu_share) ·
[Activity](https://pgtoolz.github.io/Kronika/?at=1789984000000000&view=pg.activity) ·
[Statements](https://pgtoolz.github.io/Kronika/?at=1789984000000000&view=pg.statements) ·
[Plans](https://pgtoolz.github.io/Kronika/?at=1789984000000000&view=pg.plans) ·
[Host](https://pgtoolz.github.io/Kronika/?at=1789984000000000&view=host.overview) ·
[Events](https://pgtoolz.github.io/Kronika/?at=1789984000000000&view=events).

## Install and run

[Install Kronika 1.6.0](INSTALL.md) from a [Linux release archive](docs/releases.md#download),
or [build from source](docs/build.md).

Choose `local` to record Linux and, optionally, PostgreSQL in the same VM or pod.
Choose `postgresql` for a remote server or when you only need database metrics.

### Linux and optional PostgreSQL

Start collecting Linux metrics:

```sh
sudo /usr/local/bin/kronika-collector \
  --storage-dir /var/lib/kronika
```

<a id="linux-and-postgresql"></a>
For PostgreSQL on the collector machine, supply its connection string with
`--pg-dsn` when starting collector. Use a PostgreSQL account with the
[monitoring privileges](INSTALL.md#5-postgresql).

```sh
sudo /usr/local/bin/kronika-collector \
  --storage-dir /var/lib/kronika \
  --pg-dsn 'host=127.0.0.1 port=5432 user=kronika_monitor password=replace-with-password dbname=postgres sslmode=disable'
```

In this default `local` mode, the connection also discovers the current
PostgreSQL log file. If that file is readable on the collector host, `--pg-log`
is not needed.

Leave `--postgres-effective-cpus` and `KRONIKA_POSTGRES_EFFECTIVE_CPUS` unset
for this local machine: CPU capacity comes from its recorded CPU snapshots.

### PostgreSQL only — local or remote

```sh
sudo install -d -m 0700 -o "$(id -u)" /var/lib/kronika

/usr/local/bin/kronika-collector \
  --mode postgresql \
  --storage-dir /var/lib/kronika \
  --pg-dsn 'host=pg.example.net port=5432 user=kronika_monitor password=replace-with-password dbname=postgres'
```

If the PostgreSQL CPU capacity is known, add `--postgres-effective-cpus 4`,
replacing `4` with its CPU count.
Without it, SQL metrics remain available. PostgreSQL Health is unknown.
See [collector configuration](bins/kronika-collector/README.md#remote-postgresql).

To collect from several PostgreSQL servers, run a `kronika-collector` process
for each server with its DSN and a separate storage directory. See the
[two-server example](bins/kronika-collector/README.md#several-postgresql-servers).

### View recorded data

Run `kronika-web` with the collector’s data directory.

#### For `local` mode

```sh
sudo /usr/local/bin/kronika-web --storage-dir /var/lib/kronika \
  --listen 0.0.0.0:8080
```

#### For `postgresql` mode

```sh
/usr/local/bin/kronika-web --storage-dir /var/lib/kronika \
  --listen 0.0.0.0:8080
```

Open `http://<server-ip>:8080`.

To require sign-in, add `--user kronika --password 'replace-with-a-random-password'`.
Options override their environment fallbacks; existing `KRONIKA_WEB_*` service
settings continue to work. See `kronika-web --help` for the full option list.

[Systemd setup](docs/services.md) covers running both programs as services and
changing an existing service's configuration.

### Storage

For a PostgreSQL workload with roughly 500 tables and 3,000 indexes, estimate
**about 200 MB of compressed recordings per day**. Volume depends on collection
intervals and the number of recorded objects and distinct queries.

The default storage limit is **2 GiB** (`--retention`), including journals and
indexes. When the limit is exceeded, the collector removes the oldest finished
recordings and their indexes.

`auto` and `auto:P` instead set a used-space percentage target for the whole
backing filesystem. See [storage configuration](bins/kronika-collector/README.md#storage)
for the rotation rules and automatic mode.

To keep recordings beyond local retention, [configure uploads to S3 or Google Cloud Storage](bins/kronika-collector/README.md#object-storage-archive).
[Web](bins/kronika-web/README.md#archive) can read the archive on its own or alongside
local files. It downloads missing segments on demand and caches them on disk.

## Recorded data and views

| Domain | What you can inspect | Reference |
| --- | --- | --- |
| Processes | Command, state and process number (PID), CPU use, memory and disk reads/writes, process tree and hourly activity. | [Linux metrics](docs/metrics-linux.md) |
| Host | CPU, memory, time waiting for resources (PSI), network and disks, free space and device relationships, cgroup resource limits and use. | [Linux metrics](docs/metrics-linux.md) |
| PostgreSQL sessions | Overview, Activity, Locks, Vacuum: session states and waits, blocking chains, query/transaction durations and table cleanup progress. | [PostgreSQL metrics](docs/metrics-postgresql.md) |
| Queries and plans | Statements and Plans: calls, execution/planning time, page and temporary-file reads, write-ahead log (WAL) output, SQL and plan text. | [PostgreSQL metrics](docs/metrics-postgresql.md) |
| PostgreSQL objects | Databases, Tables and Indexes: settings, size, reads and changes, maintenance and transaction ages. Grouping by database, schema and tablespace. | [PostgreSQL metrics](docs/metrics-postgresql.md) |
| Events | Diagnostic signals and PostgreSQL/PgBouncer journal entries. Open the matching log entry from a Deadlocks mark when the match is unique. | [Views and controls](docs/features.md) |
| Time and charts | Keep the metric and cursor when switching views. Compare up to three metrics over an hour or five minutes, explore activity maps and measurement distributions. | [Time and calculations](docs/metrics-time.md) |

[Views and controls](docs/features.md) explains how to select measurements, group,
search and sort rows, inspect details in Inspector, view charts and export. The
[operator guide](docs/operator-guide.md) contains four worked examples from
the 5 September recording.

![Recorded statement, SQL text and interval activity](docs/images/statements.png)

![Recorded execution plan and associated SQL](docs/images/plans.png)

## Collection and access

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/images/architecture-dark.svg">
  <img alt="Linux and PostgreSQL feed the collector, and web reads its recording for the browser and MCP clients" src="docs/images/architecture.svg">
</picture>

The default collection intervals are 5 seconds for processes, 10 seconds for
core Linux metrics, 30 seconds for PostgreSQL metrics, and 300 seconds for
tables and indexes.
[Collector configuration](bins/kronika-collector/README.md) defines source
selection, intervals, access permissions and removal of old recordings.

The web server serves the browser, HTTP API and MCP at one address and port.
The **AI** panel provides connection settings. [MCP tools](docs/features.md#mcp) return
recorded PostgreSQL and Linux snapshots, SQL and plans by ID, numeric Linux
series with timed peaks and minima, rankings, events and row details.

## Portable HTML export

**Export** saves a selected interval of your recording as one interactive HTML
file. It includes the interface and data, so tables, search and charts work without
a server or network connection.

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/images/report-export-dark.svg">
  <img alt="Export an interval from web or a saved recording into one interactive offline HTML file" src="docs/images/report-export.svg">
</picture>

[kronika-dump](bins/kronika-dump/README.md) inspects storage and extracts an
interval into a standalone ZMS recording, and [kronika-report](bins/kronika-report/README.md)
converts that recording into HTML.

## Browser support

Kronika primarily targets **Chrome/Chromium 111+** and **Firefox 128+**, and
also supports **Safari 16.4+ on macOS 13.3+ and iOS/iPadOS 16.4+** (Edge 111+
follows the Chrome floor). Portable HTML reports also require gzip stream
decompression (`DecompressionStream`) and WebAssembly; when a required capability
is missing, the report shows a localized error instead of a blank page. Older
browsers are not supported and no legacy polyfills are bundled.

Automated browser checks currently run in headless Chrome/Chromium and Playwright
WebKit. Native Safari.app, the exact Safari 16.4 floor, physical iPhone/iPad
devices, VoiceOver and device save/Files flows are not covered by that automated
gate; those checks are recorded separately and an unrun device check is never
reported as PASS.

## Documentation

- Setup: [Install](INSTALL.md) · [Archives and CI](docs/releases.md) · [Services](docs/services.md) · [Storage failures](docs/storage-recovery.md) · [Source build](docs/build.md)
- Reference: [Controls](docs/features.md) · [Time](docs/metrics-time.md) · [Linux](docs/metrics-linux.md) · [PostgreSQL](docs/metrics-postgresql.md) · [MCP](docs/mcp-clients.md)
- Programs: [Collector](bins/kronika-collector/README.md) · [Web](bins/kronika-web/README.md) · [Dump](bins/kronika-dump/README.md) · [Report](bins/kronika-report/README.md)
- Recorded fields: [Linux](docs/type-registry/os.md) · [PostgreSQL metrics](docs/type-registry/postgresql-metrics.md) · [PostgreSQL events](docs/type-registry/postgresql.md) · [PgBouncer events](docs/type-registry/pgbouncer.md)
- Development: [Libraries](crates/README.md) · [Segment format](crates/kronika-format/README.md) · [Development demo](bins/kronika-demo/README.md)

[MIT License](LICENSE).
