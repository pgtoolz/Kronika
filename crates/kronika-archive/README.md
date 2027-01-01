# kronika-archive

[Русская версия](README.ru.md)

The [collector](../../bins/kronika-collector/README.md#object-storage-archive)
and [Web](../../bins/kronika-web/README.md#archive) use `kronika-archive` to
store and read ZMS files in S3 and Google Cloud Storage.

The collector creates `<prefix>/YYYY/MM/DD/<SegmentId>.zms` before adding it
to the catalog under `<prefix>/_index/`. It never overwrites ZMS files or catalog
pages. The catalog head, `head.json.zst`, contains page references and the latest
entries. The collector replaces the head only if its version still matches the
one it read (S3 ETag or GCS generation).

## Read segments

Web keeps downloaded files in `ArchiveDiskCache`. An `ArchiveCacheLease` prevents
eviction while a query uses the file. If you don't need the files after a restart,
use `ArchiveReader` as shown below. It validates downloads and keeps them in
unnamed temporary files. Give each reader a private directory outside `DATA_ROOT`.

Configure AWS SDK credentials or Google Application Default Credentials.
Readers need only `s3:GetObject` or `storage.objects.get`.

```rust
use std::{collections::HashSet, error::Error, time::Duration};
use kronika_archive::{
    ArchiveCacheLimits, ArchiveClient, ArchiveProvider, ArchiveReader, DecodeLimits,
    Predecessor, S3Config, UploadDestination,
};
use kronika_format::ReadAt as _;

async fn read_archive(start: i64, end: i64) -> Result<(), Box<dyn Error>> {
    let destination = UploadDestination::new(
        "private-archive-bucket",
        "org/production/node-a",
        ArchiveProvider::S3(S3Config::new("us-east-1", None)?),
    )?;
    let client = ArchiveClient::connect(&destination, Duration::from_secs(30)).await?;
    let mut reader = ArchiveReader::new(
        client,
        DecodeLimits::default(),
        "/var/cache/kronika/node-a-reader",
        ArchiveCacheLimits { max_bytes: 256 * 1024 * 1024, max_files: 16 },
        5 * 1024 * 1024 * 1024,
        Duration::from_secs(30),
    )?;
    let fetched = reader
        .fetch_missing(start..=end, Predecessor::None, &HashSet::new())
        .await?;
    for failure in fetched.failures {
        eprintln!("archive segment {}: {}", failure.id.get(), failure.error);
    }
    for segment in fetched.segments {
        let mut first_byte = [0];
        segment.read_exact_at(&mut first_byte, 0)?;
    }
    Ok(())
}
```

`fetch_missing` selects segments by `min_ts` and `max_ts`. Pass the IDs of
segments you already have as the last argument to skip those downloads.
`Predecessor` controls which earlier segments to include. The reader does not
list the bucket.

Check `failures` even if the call returns `Ok`. It lists the ID and error for
each segment that failed to download or pass validation.

## Rebuild the catalog

Call `CatalogWriter::rebuild` from your application. There is no collector CLI
command for this operation:

```rust
use kronika_archive::{ArchiveClient, CatalogStoreError, CatalogWriter, DecodeLimits, RebuildReport};

async fn rebuild(client: ArchiveClient) -> Result<RebuildReport, CatalogStoreError> {
    CatalogWriter::new(client, DecodeLimits::default()).rebuild().await
}
```

Rebuilding requires `s3:ListBucket` or `storage.objects.list` in addition to the
[collector's permissions](../../bins/kronika-collector/README.md#object-storage-archive).
The method lists objects under the prefix. For each new ZMS it reads the file
tail and section catalog from the same object version. These two reads cannot
recover the whole-file SHA-256 or the original upload confirmation time.

- If `head.json.zst` is lost, only ZMS files still in the bucket can be indexed.
- If the catalog survives, it keeps entries for missing files and marks them
  `observed_missing`. A later rebuild clears the mark if the file reappears.

The method writes new pages before updating `head.json.zst` and leaves old pages
in place. If another writer updates the head first, retry after `RebuildConflict`.
For large imports, consider pausing uploads. Collection can continue.

## Retention and limits

Exclude `_index/` from ZMS expiration and cold storage rules. If bucket versioning
is enabled, set a separate retention period for old versions of `head.json.zst`.
Object age starts at creation in the bucket, not the date in the key.

- Uploads are limited to 5 GiB per ZMS. A catalog page holds up to 1024 entries.
- By default, `DecodeLimits` allows 16 MiB compressed and 64 MiB uncompressed per
  object, with a total of 256 MiB across uncompressed pages.
- For `ArchiveReader`, set the cache size, file count, maximum segment size and
  how long to remember that a file was missing.
- `rebuild` fails if the listing exceeds 100,000 pages or 1,000,000 objects.

[Tests with RustFS, AWS and GCS](../../bins/kronika-collector/README.md#archive-checks)
