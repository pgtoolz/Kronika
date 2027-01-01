use kronika_format::Entry;

use super::*;

const DAY: i64 = 86_400_000_000;
const DAY_START: i64 = DAY * 20_000;

fn entry(id: i64, min_ts: i64, max_ts: i64, type_ids: &[u32]) -> ArchiveEntry {
    ArchiveEntry {
        id: SegmentId::new(id).expect("test segment ID"),
        min_ts,
        max_ts,
        size: 128,
        sha256: Some([7; 32]),
        confirmed_at: Some(123_456),
        type_ids: type_ids.to_vec(),
        sections: type_ids
            .iter()
            .map(|type_id| ArchiveSection {
                type_id: *type_id,
                rows: 1,
                len: 1,
            })
            .collect(),
    }
}

fn add(catalog: &mut ArchiveCatalog, entry: ArchiveEntry) -> CatalogUpdate {
    catalog
        .add(entry)
        .expect("valid addition")
        .expect("new ID changes the catalog")
}

fn one_page() -> (CatalogHead, Page, Vec<u8>) {
    let page = Page {
        version: CATALOG_VERSION,
        entries: vec![entry(DAY_START, DAY_START - 10, DAY_START + 10, &[1, 2])],
    };
    let bytes = encode_json(&page, "page").expect("encode page");
    let reference = PageRef::for_page(&page, &bytes);
    let head = CatalogHead {
        version: CATALOG_VERSION,
        pages: vec![reference],
        tail: Vec::new(),
        observed_missing: BTreeSet::new(),
    };
    (head, page, bytes)
}

#[test]
fn catalog_metadata_comes_from_real_zms_catalog() {
    let zms = ZmsCatalog {
        entries: vec![
            Entry {
                type_id: 20,
                flags: 0,
                offset: 4,
                len: 3,
                rows: 0,
                crc32c: 1,
            },
            Entry {
                type_id: 10,
                flags: 0,
                offset: 7,
                len: 5,
                rows: 2,
                crc32c: 2,
            },
            Entry {
                type_id: 10,
                flags: 0,
                offset: 12,
                len: 7,
                rows: 3,
                crc32c: 3,
            },
            Entry {
                type_id: 5,
                flags: 0,
                offset: 19,
                len: 7,
                rows: 1,
                crc32c: 4,
            },
        ],
        min_ts: 100,
        max_ts: 200,
        format_version: kronika_format::FORMAT_VERSION,
        window_count: 3,
    };
    let entry = ArchiveEntry::from_catalog(
        SegmentId::new(DAY_START).expect("ID"),
        4096,
        None,
        None,
        &zms,
    )
    .expect("catalog metadata");
    assert_eq!((entry.min_ts, entry.max_ts, entry.size), (100, 200, 4096));
    assert_eq!(entry.type_ids, [5, 10]);
    assert_eq!(
        entry.sections.as_ref(),
        [
            ArchiveSection {
                type_id: 5,
                rows: 1,
                len: 7,
            },
            ArchiveSection {
                type_id: 10,
                rows: 5,
                len: 12,
            },
            ArchiveSection {
                type_id: 20,
                rows: 0,
                len: 3,
            },
        ]
    );
    assert_eq!((entry.sha256, entry.confirmed_at), (None, None));

    let mut catalog = ArchiveCatalog::new();
    let head = add(&mut catalog, entry).head;
    let decoded = ArchiveCatalog::decode(&head, &[], DecodeLimits::default()).expect("round trip");
    let entry = decoded.entries().next().expect("one entry");
    assert_eq!((entry.sha256, entry.confirmed_at), (None, None));
    let json = zstd::stream::decode_all(head.as_slice()).expect("decompress head");
    let json = String::from_utf8(json).expect("JSON UTF-8");
    assert!(json.contains("\"sha256\":null"));
    assert!(json.contains("\"confirmed_at\":null"));
    assert!(!json.contains("available"));
}

#[test]
fn selection_matches_explicit_local_cases_across_days_and_late_backfill() {
    let backfill = DAY_START + DAY + 12 * 3_600_000_000;
    let crossing = DAY_START + DAY - 300;
    let old_type1 = DAY_START + 100;
    let current = DAY_START + DAY + 900;
    let old_type2 = DAY_START + 300;
    let mut catalog = ArchiveCatalog::new();
    // Publication order intentionally differs from both IDs and real timestamps.
    for entry in [
        entry(backfill, 50, 60, &[3]),
        entry(crossing, crossing, DAY_START + DAY + 300, &[2]),
        entry(old_type1, 100, 200, &[1]),
        entry(current, current, DAY_START + DAY + 1_000, &[]),
        entry(old_type2, 250, 350, &[2]),
    ] {
        add(&mut catalog, entry);
    }

    let after = DAY_START + DAY + 2_000;
    let cases = [
        (
            (Bound::Unbounded, Bound::Unbounded),
            Predecessor::None,
            vec![old_type1, old_type2, crossing, current, backfill],
        ),
        (
            (
                Bound::Included(DAY_START + DAY),
                Bound::Included(DAY_START + DAY + 1_000),
            ),
            Predecessor::None,
            vec![crossing, current],
        ),
        (
            (Bound::Excluded(DAY_START + DAY + 300), Bound::Unbounded),
            Predecessor::None,
            vec![current],
        ),
        (
            (Bound::Included(55), Bound::Excluded(200)),
            Predecessor::None,
            vec![old_type1, backfill],
        ),
        (
            (Bound::Included(200), Bound::Excluded(200)),
            Predecessor::None,
            Vec::new(),
        ),
        (
            (Bound::Included(after), Bound::Unbounded),
            Predecessor::Closest,
            vec![current],
        ),
        (
            (Bound::Included(after), Bound::Unbounded),
            Predecessor::ForTypes(&[1, 2, 3]),
            vec![old_type1, crossing, backfill],
        ),
        (
            (Bound::Included(after), Bound::Unbounded),
            Predecessor::ForTypes(&[]),
            Vec::new(),
        ),
    ];
    for (range, predecessor, expected) in cases {
        let actual = catalog
            .select(range, predecessor)
            .into_iter()
            .map(|entry| entry.id.get())
            .collect::<Vec<_>>();
        assert_eq!(actual, expected);
    }
}

#[test]
fn predecessor_ties_and_inclusive_bounds_match_local_rules() {
    let mut catalog = ArchiveCatalog::new();
    add(&mut catalog, entry(10, 0, 100, &[1]));
    add(&mut catalog, entry(20, 0, 100, &[2]));
    add(&mut catalog, entry(30, 200, 300, &[1, 2]));

    let selected = catalog.select(101..200, Predecessor::Closest);
    assert_eq!(
        selected
            .iter()
            .map(|entry| entry.id.get())
            .collect::<Vec<_>>(),
        [20]
    );
    let selected = catalog.select(101..200, Predecessor::ForTypes(&[1, 2]));
    assert_eq!(
        selected
            .iter()
            .map(|entry| entry.id.get())
            .collect::<Vec<_>>(),
        [10, 20]
    );
    let selected = catalog.select(
        (Bound::Excluded(100), Bound::Included(200)),
        Predecessor::None,
    );
    assert_eq!(
        selected
            .iter()
            .map(|entry| entry.id.get())
            .collect::<Vec<_>>(),
        [30]
    );

    assert!(!overlaps(&(..i64::MIN), i64::MIN, i64::MIN));
    assert!(!overlaps(
        &(Bound::Excluded(i64::MAX), Bound::Unbounded),
        i64::MAX,
        i64::MAX
    ));
    assert!(before_start(&(Bound::Excluded(100), Bound::Unbounded), 100));
    assert!(!before_start(&(..), i64::MIN));
}

#[test]
fn duplicate_ids_dedup_and_different_known_hashes_conflict() {
    let mut catalog = ArchiveCatalog::new();
    let original = entry(DAY_START, 10, 20, &[1]);
    add(&mut catalog, original.clone());
    let mut retry = original.clone();
    retry.confirmed_at = Some(999_999);
    assert!(catalog.add(retry).expect("same hash").is_none());
    assert_eq!(
        catalog.entries().next().expect("entry").confirmed_at,
        Some(123_456)
    );

    let mut rebuilt = original.clone();
    rebuilt.sha256 = None;
    rebuilt.confirmed_at = None;
    assert!(
        catalog
            .add(rebuilt)
            .expect("unknown is not a conflict")
            .is_none()
    );

    let mut conflicting = original;
    conflicting.sha256 = Some([8; 32]);
    assert!(matches!(
        catalog.add(conflicting),
        Err(CatalogError::Conflict { id }) if id.get() == DAY_START
    ));
    assert_eq!(catalog.entries().count(), 1);
}

#[test]
fn unknown_rebuild_hash_dedup_does_not_prove_byte_identity() {
    let mut catalog = ArchiveCatalog::new();
    let mut rebuilt = entry(DAY_START, 10, 20, &[1]);
    rebuilt.sha256 = None;
    rebuilt.confirmed_at = None;
    add(&mut catalog, rebuilt.clone());

    for hash in [[1; 32], [2; 32]] {
        let mut observed = rebuilt.clone();
        observed.sha256 = Some(hash);
        assert!(
            catalog
                .add(observed)
                .expect("an unknown stored hash cannot adjudicate observed hashes")
                .is_none()
        );
    }
    let stored = catalog.entries().next().expect("stored rebuild entry");
    assert_eq!((stored.sha256, stored.confirmed_at), (None, None));

    let mut wrong_size = rebuilt.clone();
    wrong_size.size += 1;
    let mut wrong_bounds = rebuilt.clone();
    wrong_bounds.max_ts += 1;
    let mut wrong_types = rebuilt;
    wrong_types.type_ids.push(2);
    wrong_types.sections = wrong_types
        .sections
        .iter()
        .copied()
        .chain([ArchiveSection {
            type_id: 2,
            rows: 1,
            len: 1,
        }])
        .collect();
    for incompatible in [wrong_size, wrong_bounds, wrong_types] {
        assert!(matches!(
            catalog.add(incompatible),
            Err(CatalogError::Conflict { id }) if id.get() == DAY_START
        ));
    }
    assert_eq!(catalog.entries().count(), 1);
}

#[test]
fn full_page_is_returned_before_its_new_head_and_aggregates_backfill() {
    let mut catalog = ArchiveCatalog::new();
    let mut sealed = None;
    for index in 0..PAGE_ENTRIES {
        let id = DAY_START + i64::try_from(index).expect("page index") + 1_000;
        let mut entry = entry(id, id, id + 5, &[1]);
        if index == 500 {
            entry.min_ts = DAY_START - 50;
            entry.max_ts = DAY_START - 40;
        }
        let update = add(&mut catalog, entry);
        if index + 1 < PAGE_ENTRIES {
            assert!(update.page.is_none());
        } else {
            sealed = update.page;
        }
    }
    let page = sealed.expect("1024th record closes the page");
    assert_eq!(
        Sha256::digest(&page.bytes).as_slice(),
        page.reference.sha256
    );
    assert_eq!(page.reference.min_ts, DAY_START - 50);
    assert_eq!(page.reference.max_ts, DAY_START + 1_000 + 1023 + 5);
    assert_eq!(
        page.reference.entries,
        u32::try_from(PAGE_ENTRIES).expect("page limit")
    );
    assert!(page.key().starts_with("_index/pages/"));
    assert!(catalog.head.tail().is_empty());

    let tail_id = DAY_START + 50_000;
    let update = add(
        &mut catalog,
        entry(tail_id, DAY_START + 1, DAY_START + 2, &[2]),
    );
    assert!(update.page.is_none());
    let decoded = ArchiveCatalog::decode(
        &update.head,
        &[page.bytes.as_slice()],
        DecodeLimits::default(),
    )
    .expect("decode sealed page and tail");
    assert_eq!(decoded.entries().count(), PAGE_ENTRIES + 1);
    assert_eq!(decoded.head().pages(), &[page.reference]);
    assert_eq!(
        decoded.ranges().last(),
        Some((DAY_START + 1, DAY_START + 2))
    );
    let selected = decoded.select(DAY_START..=DAY_START + 3, Predecessor::ForTypes(&[1, 2]));
    assert_eq!(
        selected
            .into_iter()
            .map(|entry| entry.id.get())
            .collect::<Vec<_>>(),
        [DAY_START + 1_500, tail_id]
    );
}

#[test]
fn adding_to_a_decoded_full_tail_seals_only_the_old_page() {
    let head = CatalogHead {
        version: CATALOG_VERSION,
        pages: Vec::new(),
        tail: (0..PAGE_ENTRIES)
            .map(|index| {
                let id = DAY_START + i64::try_from(index).expect("page index");
                entry(id, id, id, &[1])
            })
            .collect(),
        observed_missing: BTreeSet::new(),
    };
    let bytes = encode_json(&head, "head").expect("encode full tail");
    let mut catalog = ArchiveCatalog::decode(&bytes, &[], DecodeLimits::default())
        .expect("a tail may contain exactly 1024 records");
    let new_id = DAY_START + 100_000;
    let update = add(&mut catalog, entry(new_id, new_id, new_id, &[1]));
    assert_eq!(
        update.page.expect("old tail closes").reference.entries,
        1024
    );
    assert_eq!(
        catalog
            .head()
            .tail()
            .iter()
            .map(|entry| entry.id.get())
            .collect::<Vec<_>>(),
        [new_id]
    );
}

#[test]
fn page_hash_bounds_count_and_global_duplicates_are_checked() {
    let (head, mut page, bytes) = one_page();
    let head_bytes = encode_json(&head, "head").expect("head");
    let mut wrong_hash = head.clone();
    wrong_hash.pages[0].sha256[0] ^= 1;
    let wrong_hash = encode_json(&wrong_hash, "head").expect("head");
    assert!(ArchiveCatalog::decode(&wrong_hash, &[&bytes], DecodeLimits::default()).is_err());

    page.entries[0].min_ts -= 1;
    let changed = encode_json(&page, "page").expect("changed page");
    let mut stale_aggregate = head;
    stale_aggregate.pages[0].sha256 = Sha256::digest(&changed).into();
    stale_aggregate.pages[0].bytes = changed.len() as u64;
    let stale_aggregate = encode_json(&stale_aggregate, "head").expect("head");
    assert!(matches!(
        ArchiveCatalog::decode(&stale_aggregate, &[&changed], DecodeLimits::default()),
        Err(CatalogError::InvalidFormat(message)) if message.contains("aggregate")
    ));

    let (mut duplicate, page, bytes) = one_page();
    duplicate.tail.push(page.entries[0].clone());
    let duplicate = encode_json(&duplicate, "head").expect("head");
    assert!(ArchiveCatalog::decode(&duplicate, &[&bytes], DecodeLimits::default()).is_err());

    let (mut bad_version, _, _) = one_page();
    bad_version.version += 1;
    let bad_version = encode_json(&bad_version, "head").expect("head");
    assert!(matches!(
        ArchiveCatalog::decode(&bad_version, &[], DecodeLimits::default()),
        Err(CatalogError::UnsupportedVersion { version: 2 })
    ));
    assert!(ArchiveCatalog::decode(&head_bytes, &[], DecodeLimits::default()).is_err());
}

#[test]
fn malformed_head_fields_and_corrupt_compression_are_rejected() {
    let valid = CatalogHead {
        version: CATALOG_VERSION,
        pages: Vec::new(),
        tail: vec![entry(DAY_START, 10, 20, &[1, 2])],
        observed_missing: BTreeSet::new(),
    };
    let mut value = serde_json::to_value(&valid).expect("JSON value");

    value["tail"][0]["id"] = serde_json::json!(i64::MAX);
    assert!(CatalogHead::decode(&compress(&value), DecodeLimits::default()).is_err());
    value = serde_json::to_value(&valid).expect("JSON value");
    value["tail"][0]["type_ids"] = serde_json::json!([2, 1]);
    assert!(CatalogHead::decode(&compress(&value), DecodeLimits::default()).is_err());
    value = serde_json::to_value(&valid).expect("JSON value");
    value["tail"][0]["sha256"] = serde_json::json!("AA");
    assert!(CatalogHead::decode(&compress(&value), DecodeLimits::default()).is_err());
    value = serde_json::to_value(&valid).expect("JSON value");
    value["available"] = serde_json::json!(false);
    assert!(CatalogHead::decode(&compress(&value), DecodeLimits::default()).is_err());

    let mut corrupt = encode_json(&valid, "head").expect("head");
    corrupt[0] ^= 0xff;
    assert!(CatalogHead::decode(&corrupt, DecodeLimits::default()).is_err());
}

#[test]
fn decode_limits_cover_compressed_decompressed_and_all_pages() {
    let head = CatalogHead {
        version: CATALOG_VERSION,
        pages: Vec::new(),
        tail: vec![entry(DAY_START, 10, 20, &[1])],
        observed_missing: BTreeSet::new(),
    };
    let bytes = encode_json(&head, "head").expect("head");
    let limits = DecodeLimits {
        max_compressed_bytes: bytes.len() - 1,
        ..DecodeLimits::default()
    };
    assert!(matches!(
        CatalogHead::decode(&bytes, limits),
        Err(CatalogError::SizeLimit { object: "head", .. })
    ));
    let limits = DecodeLimits {
        max_decompressed_bytes: 16,
        ..DecodeLimits::default()
    };
    assert!(matches!(
        CatalogHead::decode(&bytes, limits),
        Err(CatalogError::SizeLimit { object: "head", .. })
    ));

    let (head, _, page) = one_page();
    let head = encode_json(&head, "head").expect("head");
    let limits = DecodeLimits {
        max_total_page_bytes: 1,
        ..DecodeLimits::default()
    };
    assert!(matches!(
        ArchiveCatalog::decode(&head, &[&page], limits),
        Err(CatalogError::SizeLimit {
            object: "all pages",
            ..
        })
    ));
}

#[test]
fn new_page_respects_total_decoded_limit_without_mutating_catalog() {
    let (head, page, bytes) = one_page();
    let page_json_bytes = serde_json::to_vec(&page).expect("page JSON").len();
    let limits = DecodeLimits {
        max_total_page_bytes: page_json_bytes,
        ..DecodeLimits::default()
    };
    let mut catalog = ArchiveCatalog::from_head(head, &[&bytes], limits).expect("one page fits");
    for index in 0..PAGE_ENTRIES - 1 {
        let id = DAY_START + 1_000 + i64::try_from(index).expect("page index");
        add(&mut catalog, entry(id, id, id, &[1]));
    }
    let before_head = catalog.head.clone();
    let before_entries = catalog.entries().cloned().collect::<Vec<_>>();
    let before_total = catalog.total_page_bytes;
    let id = DAY_START + 1_000 + i64::try_from(PAGE_ENTRIES - 1).expect("page index");
    assert!(matches!(
        catalog.add(entry(id, id, id, &[1])),
        Err(CatalogError::SizeLimit {
            object: "all pages",
            limit
        }) if limit == page_json_bytes
    ));
    assert_eq!(catalog.head, before_head);
    assert_eq!(
        catalog.entries().cloned().collect::<Vec<_>>(),
        before_entries
    );
    assert_eq!(catalog.total_page_bytes, before_total);
    assert_eq!(catalog.limits, limits);
}

#[test]
fn from_head_revalidates_a_directly_deserialized_head() {
    let valid = CatalogHead {
        version: CATALOG_VERSION,
        pages: Vec::new(),
        tail: vec![entry(DAY_START, 10, 20, &[1])],
        observed_missing: BTreeSet::new(),
    };
    let mut value = serde_json::to_value(valid).expect("JSON value");
    value["tail"][0]["min_ts"] = serde_json::json!(30);
    let head = serde_json::from_value::<CatalogHead>(value)
        .expect("Deserialize itself does not run catalog validation");
    assert!(matches!(
        ArchiveCatalog::from_head(head, &[], DecodeLimits::default()),
        Err(CatalogError::InvalidFormat(_))
    ));
}

fn compress(value: &serde_json::Value) -> Vec<u8> {
    let json = serde_json::to_vec(value).expect("JSON");
    zstd::stream::encode_all(json.as_slice(), ZSTD_LEVEL).expect("Zstd")
}

#[test]
fn rebuild_batch_seals_multiple_pages_and_preserves_order_hashes_and_remainder() {
    const INITIAL_TAIL: usize = 5;

    let mut catalog = ArchiveCatalog::new();
    for index in 0..INITIAL_TAIL {
        let id = DAY_START + i64::try_from(index).expect("initial tail index");
        add(&mut catalog, entry(id, id - 10, id + 10, &[1]));
    }
    let mut expected = catalog.entries().cloned().collect::<Vec<_>>();
    let mut pending = Vec::with_capacity(3 * PAGE_ENTRIES);
    for index in 0..3 * PAGE_ENTRIES {
        let id = DAY_START + 1_000 + i64::try_from(index).expect("pending index");
        pending.push(entry(id, id - 10, id + 10, &[1]));
    }
    expected.extend(pending.iter().cloned());
    let live_ids = expected
        .iter()
        .map(|entry| entry.id)
        .collect::<HashSet<_>>();

    let update = catalog
        .reconcile_entries(pending, Some(&live_ids))
        .expect("seal three pages");
    assert_eq!(update.added, 3 * PAGE_ENTRIES);
    assert_eq!(update.pages.len(), 3);
    assert!(
        update
            .pages
            .iter()
            .all(|page| page.reference.entries == 1024)
    );
    assert_eq!(catalog.head().tail().len(), INITIAL_TAIL);
    assert_eq!(
        update.head,
        catalog.encode_head().expect("current head encoding")
    );

    let page_bytes = update
        .pages
        .iter()
        .map(|page| page.bytes.as_slice())
        .collect::<Vec<_>>();
    let decoded = ArchiveCatalog::decode(&update.head, &page_bytes, DecodeLimits::default())
        .expect("page hashes and aggregates must match the rebuilt head");
    assert_eq!(decoded.head().pages().len(), 3);
    assert_eq!(decoded.head().tail().len(), INITIAL_TAIL);
    assert_eq!(decoded.entries().cloned().collect::<Vec<_>>(), expected);
}
