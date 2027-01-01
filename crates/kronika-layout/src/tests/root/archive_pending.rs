use std::io::Read as _;

use super::*;

#[test]
fn archive_journal_names_are_control_files_and_updates_are_atomic() {
    let directory = tempfile::tempdir().unwrap();
    let root = DataRoot::open(directory.path()).unwrap();
    root.replace_archive_pending(b"first").unwrap();
    std::fs::write(
        directory.path().join(ARCHIVE_PENDING_TEMP_NAME),
        b"stale temporary",
    )
    .unwrap();

    let snapshot = root.scan(LayoutLimits::default()).unwrap();
    assert!(snapshot.foreign_entries.is_empty());

    root.replace_archive_pending(b"second").unwrap();
    let mut contents = String::new();
    root.open_archive_pending()
        .unwrap()
        .unwrap()
        .read_to_string(&mut contents)
        .unwrap();
    assert_eq!(contents, "second");
    root.remove_archive_pending().unwrap();
    assert!(root.open_archive_pending().unwrap().is_none());
}

#[test]
fn archive_journal_never_follows_final_or_temporary_symlinks() {
    let directory = tempfile::tempdir().unwrap();
    let root = DataRoot::open(directory.path()).unwrap();
    let target = directory.path().join("target");
    std::fs::write(&target, b"unchanged").unwrap();
    symlink(&target, directory.path().join(ARCHIVE_PENDING_NAME)).unwrap();
    assert!(root.open_archive_pending().is_err());
    assert!(root.remove_archive_pending().is_err());
    root.replace_archive_pending(b"replacement").unwrap();
    assert_eq!(std::fs::read(&target).unwrap(), b"unchanged");

    std::fs::remove_file(directory.path().join(ARCHIVE_PENDING_NAME)).unwrap();
    symlink(&target, directory.path().join(ARCHIVE_PENDING_TEMP_NAME)).unwrap();
    assert!(root.replace_archive_pending(b"replacement").is_err());
    assert_eq!(std::fs::read(target).unwrap(), b"unchanged");
}

#[test]
fn archive_journal_unlinks_stale_temp_without_truncating_its_hardlinks() {
    let directory = tempfile::tempdir().unwrap();
    let root = DataRoot::open(directory.path()).unwrap();
    let target = directory.path().join("target");
    std::fs::write(&target, b"foreign contents").unwrap();
    std::fs::hard_link(&target, directory.path().join(ARCHIVE_PENDING_TEMP_NAME)).unwrap();

    root.replace_archive_pending(b"new journal").unwrap();

    assert_eq!(std::fs::read(target).unwrap(), b"foreign contents");
    let mut contents = Vec::new();
    root.open_archive_pending()
        .unwrap()
        .unwrap()
        .read_to_end(&mut contents)
        .unwrap();
    assert_eq!(contents, b"new journal");
}
