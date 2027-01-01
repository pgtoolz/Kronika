//! Planning and MCP must work from metadata alone, with no storage client.

use kronika_query::{PredecessorSelection, QueryDataset, SegmentBounds, SegmentSelection};
use kronika_reader::SegmentKind;

use super::*;
use crate::{
    query_adapter::NativeDataset,
    tests::artifacts::{Fixture, SEGMENT_ID},
};

#[test]
fn local_wal_wins_and_the_next_archive_segment_is_a_lazy_predecessor() {
    let mut local = Fixture::new();
    local.append_diskstats(&[(100, 0, 99)]);
    let directory = tempfile::tempdir().expect("cache directory");
    let mut config = crate::config::parse_from([
        "kronika-web",
        "--storage-dir",
        local.root().to_str().expect("local path"),
        "--archive-provider",
        "gcs",
        "--archive-bucket",
        "archive",
        "--archive-prefix",
        "node-a",
        "--cache-dir",
        directory.path().to_str().expect("cache path"),
    ])
    .expect("hybrid configuration");
    let settings = config.archive.as_mut().expect("archive");
    let cache = ArchiveDiskCache::open(&settings.cache_dir, &settings.destination, settings.limits)
        .expect("empty cache");
    let mut remote = entry(SEGMENT_ID + HOUR, 500);
    remote.type_ids = vec![1_108_001];
    remote.sections = Arc::from([kronika_archive::ArchiveSection {
        type_id: 1_108_001,
        rows: 4,
        len: 128,
    }]);
    let after = remote.max_ts + 1;
    let runtime = ArchiveRuntime {
        inner: Arc::new(Inner {
            cache,
            archive_only: false,
            state: Mutex::new(State {
                catalog: Some(Arc::from([
                    Arc::new(entry(SEGMENT_ID, 100)),
                    Arc::new(remote),
                ])),
                attempted: true,
                ..State::default()
            }),
            changed: Condvar::new(),
        }),
    };
    settings.runtime = Some(runtime);
    let dataset = NativeDataset::from_config(&config).expect("dataset");
    let catalog = dataset.catalog().expect("hybrid catalog");
    let all = catalog
        .segments(SegmentSelection::new(SegmentBounds::all()))
        .expect("metadata");
    assert_eq!(all.segments.len(), 2);
    assert_eq!(all.segments[0].kind(), SegmentKind::Active);
    assert_eq!(
        dataset.segment(SEGMENT_ID).unwrap().segments[0].kind(),
        SegmentKind::Active
    );
    assert_eq!(all.segments[1].sections()[0].bytes, 128);
    assert!(
        dataset.open(&all.segments[1]).is_err(),
        "offline miss is not an empty segment"
    );

    for predecessor in [
        PredecessorSelection::Closest,
        PredecessorSelection::ForLayouts(vec![1_108_001]),
    ] {
        let prior = catalog
            .segments(SegmentSelection {
                bounds: SegmentBounds::half_open(after, after + 1),
                predecessor,
            })
            .expect("global predecessor");
        assert_eq!(prior.segments.len(), 1);
        assert_eq!(prior.segments[0].id(), SEGMENT_ID + HOUR);
    }
    let mcp = crate::mcp::context::call(&config, serde_json::Map::new(), &|| false);
    let content = mcp.structured_content.expect("MCP catalog");
    assert!(
        content["sections"]
            .as_array()
            .expect("sections")
            .iter()
            .any(|section| { section["logical_name"] == "os_diskstats" && section["rows"] == "5" }),
        "{content}"
    );
}
