# kronika-web

[Русская версия](README.ru.md) · [Install](../../INSTALL.md)

`kronika-web` serves a collector recording through the browser, HTTP API and MCP.
It reads the local directory, an [S3 or GCS archive](#archive), or both.

[Storage failures and recovery](../../docs/storage-recovery.md) explains what
happens after an abrupt stop or when a recording cannot be read.

## Configuration

Command-line options override environment variables; environment variables override
built-in defaults. Settings are read and validated before runtime startup. To apply
changed settings, restart the process. Existing environment-only services continue
to work. For systemd use the [service instructions](../../docs/services.md#operations).
Run `kronika-web --help` for all options and examples. Source: [config.rs](src/config.rs).

| Option | Environment fallback | Default | Accepted value and meaning |
| --- | --- | --- | --- |
| `--storage-dir DIR` | `KRONIKA_STORAGE_DIR` | Required without an archive | Collector directory with `active.wal` and dated `YYYY/MM/DD/*.zms` files. Requires write access for `.idx` files and `.kronika-index.owner.lock`. |
| `--listen IP:PORT` | `KRONIKA_WEB_LISTEN` | `127.0.0.1:8080` | IP address and port, including IPv6 as `[::1]:8080`. Hostnames are not accepted. Plain HTTP. |
| `--sources SOURCES` | `KRONIKA_WEB_SOURCES` | `all` | `none`, `os`, `postgresql`, or `all`. Legacy bitsets also work: `0` neither, `1` OS, `2` PostgreSQL, `3` both. |
| `--user USER` | `KRONIKA_WEB_USER` | Unset | Nonempty user name. |
| `--password PASSWORD` | `KRONIKA_WEB_PASSWORD` | Unset | Nonempty password. |
| `--demo synthetic` | `KRONIKA_WEB_DEMO` | Unset | Marks the catalog and interface as a synthetic recording. Only `synthetic` is accepted. |
| — | `TMPDIR` | System temporary directory, normally `/tmp` | Writable filesystem location for export temporary files. |

When both credentials are unset, the browser, API and MCP require no
authentication. When both are nonempty, authentication is required.
Setting only one credential or an explicitly empty value prevents startup.
Credentials can come from options, environment variables, or a combination of both.
To clear inherited credentials or demo mode, unset the corresponding environment
variables before starting the process.

Use `--sources` or `KRONIKA_WEB_SOURCES` to override the catalog's `configured`
flags. This does not filter recorded data or change collection.

## Run

Use the collector's recording directory.

```sh
sudo /usr/local/bin/kronika-web --storage-dir /var/lib/kronika \
  --listen 0.0.0.0:8080
```

Open `http://<server-ip>:8080`.

To require sign-in, add `--user kronika --password 'replace-with-a-random-password'`.
Environment variables:

```sh
sudo env KRONIKA_STORAGE_DIR=/var/lib/kronika \
  KRONIKA_WEB_LISTEN=0.0.0.0:8080 KRONIKA_WEB_USER=kronika \
  KRONIKA_WEB_PASSWORD='replace-with-a-random-password' /usr/local/bin/kronika-web
```

API and MCP then accept HTTP Basic credentials. Protected API requests also
accept the browser session cookie.

For local access or a reverse proxy on the same machine, use
`--listen 127.0.0.1:8080`, which is also the default when unset.

## Archive

Use the [collector's](../kronika-collector/README.md#object-storage-archive) bucket and prefix.
Web needs read access to `_index/` and ZMS objects and never writes to the bucket.
Credentials come from the AWS chain or Google Application Default Credentials.

```sh
kronika-web --archive-provider s3 --archive-bucket recordings \
  --archive-prefix production/node-a --archive-region eu-west-1 \
  --cache-dir /var/cache/kronika-web
```

For GCS, use `--archive-provider gcs` and omit `--archive-region` and `--archive-endpoint`.
The optional endpoint is for S3-compatible services. Add `--storage-dir` to read
both sources; unset `KRONIKA_STORAGE_DIR` for archive-only mode. Web archive
options use `KRONIKA_WEB_ARCHIVE_*` (for example, `KRONIKA_WEB_ARCHIVE_BUCKET`),
not the collector's variables.

Local ZMS and WAL take precedence over cache and archive. The catalog
refreshes in the background. The calendar shows each hour's source without
downloading ZMS. Queries and exports download missing files to disk, including
earlier samples used to calculate rates. Downloads report bytes and file counts.
If cloud storage is unavailable, local and unexpired cached files remain readable
after a restart.

| Option | Environment fallback | Default | Meaning |
| --- | --- | --- | --- |
| `--cache-dir` | `KRONIKA_WEB_CACHE_DIR` | Required with an archive | Private writable directory outside collector storage. One Web process per archive cache. |
| `--cache-max-bytes` | `KRONIKA_WEB_CACHE_MAX_BYTES` | `1073741824` | Combined limit for cached ZMS, indexes and reserved downloads. All files needed together must fit. |
| `--cache-max-age` | `KRONIKA_WEB_CACHE_MAX_AGE` | `3600` | Idle seconds before eviction; space pressure evicts unused files earlier. |
| `--archive-max-downloads` | `KRONIKA_WEB_ARCHIVE_MAX_DOWNLOADS` | `4` | Concurrent downloads across requests, `1`–`16`. |

## Endpoints

| Route | Methods | Contract |
| --- | --- | --- |
| `/` | `GET`, `HEAD` | Embedded browser interface. |
| `/auth/session` | `GET`, `POST`, `DELETE` | Check, create from Basic credentials, or clear a browser session. Cookies receive `Secure` over HTTPS. |
| `/api/archive-sources` | `GET` | Archive status and UTC hour ranges by source: local, cache or remote. |
| `/api/archive-progress?from=…&to=…` | `GET` | Ready, downloading and total archive bytes and files for inclusive Unix microsecond bounds. |
| `/api/export?from=<unix_second>&to=<unix_second>` | `GET` | HTML attachment for inclusive whole-second bounds. |
| `/api/snapshot/neighbor` | `GET` | Previous/next recorded timestamp for the requested sections. See below. |
| Other `/api/*` | `GET` | JSON/NDJSON resources for recorded data. |
| `/mcp` | `POST` | Stateless Streamable HTTP. Query strings and `Origin` headers are rejected. [MCP reference](../../docs/mcp-clients.md). |

Snapshot navigation accepts `section` (repeatable, at most 32), `at`, and
`direction=next|previous`. Optional `from` and `to` bound the search inclusively.
All timestamps are Unix microseconds. The result is the nearest recorded sample
at least one second in the requested direction, across segment boundaries:

```json
{"record":"snapshot_neighbor","at":"1789669528791282","segment_id":"1789668693080235"}
```

Both values are `null` when no sample is available. Navigation responses use
`Cache-Control: private,no-store` and no ETag, so a later request can find newly
appended data after an empty result. Existing immutable snapshot responses keep
their caching. HTML reports run the same search inside their exported time range.

Screen snapshot requests use `selection=latest` to choose the newest observation
not after `at`, including data in overlapping earlier segments. The default
`selection=anchor` preserves the explicit segment's precedence. Exact row
requests remain pinned to their recorded row. Separate URLs and validators keep
the two selection modes from sharing cached responses.

## Export files

An export creates two temporary files: sliced ZMS, and a file used first for
slice scratch data then for the complete HTML. Both exist simultaneously and
are deleted when closed. The service account needs write access and space for
both. The default temporary directory works without additional setup. If an
existing systemd service restricts writable paths, you can configure a separate
directory. For the root service in the [service guide](../../docs/services.md),
create it first:

```sh
sudo install -d -m 0700 /var/tmp/kronika-web
```

Add these settings to that service:

```ini
[Service]
Environment=TMPDIR=/var/tmp/kronika-web
ReadWritePaths=/var/tmp/kronika-web
```

After changing the service settings, reload systemd and restart that service.
A service running as another user needs ownership or write access to the chosen
directory. Each process prepares at most one export at a time. Sources: [export.rs](src/export.rs),
[config.rs](src/config.rs).

## Process interface

`-h` prints a brief option reference, `--help` adds examples and operational notes,
and `--version` prints the version. All three write to stdout and exit before
configuration validation, storage access or runtime startup. Request, connection
and export errors and export timings go to stderr. Web has no log-level setting. `Ctrl+C` or
`SIGTERM` terminates web. Startup/configuration errors exit nonzero.
