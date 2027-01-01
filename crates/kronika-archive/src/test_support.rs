use kronika_format::{PartMeta, SectionInput, build_part};

pub(crate) fn zms(raw_id: i64, body: &[u8]) -> Vec<u8> {
    build_part(
        &[SectionInput {
            type_id: 1_006_001,
            rows: 1,
            body,
        }],
        PartMeta {
            min_ts: raw_id,
            max_ts: raw_id + 10,
        },
    )
}

pub(crate) fn parse_range(value: &str) -> Option<(usize, usize)> {
    let (start, end) = value.strip_prefix("bytes=")?.split_once('-')?;
    Some((start.parse().ok()?, end.parse().ok()?))
}
