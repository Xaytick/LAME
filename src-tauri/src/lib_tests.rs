use notify::{Event as NotifyEvent, EventKind as NotifyEventKind};
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};

use crate::fs_ops::{
    create_file_exclusive_impl, list_dir_impl, read_file_checked, rename_path_impl,
    MAX_READ_FILE_BYTES,
};
use crate::media::{strip_url_query_fragment, validate_open_target};
use crate::path_safety::{atomic_write_bytes, safe_write_target, ATOMIC_TMP_SEQ};
use crate::search::{search_in_files_impl, MAX_SEARCH_FILE_BYTES};
use crate::watcher::should_emit_watch_event;

fn unique_temp_dir(label: &str) -> PathBuf {
    let nanos = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .unwrap_or_default()
        .as_nanos();
    let seq = ATOMIC_TMP_SEQ.fetch_add(1, Ordering::Relaxed);
    let dir = std::env::temp_dir().join(format!(
        "lame-test-{}-{}-{}-{}",
        label,
        std::process::id(),
        nanos,
        seq
    ));
    fs::create_dir_all(&dir).unwrap();
    dir
}

#[test]
fn unicode_case_insensitive_search_does_not_panic() {
    let dir = unique_temp_dir("unicode-search");
    // İ (U+0130, 2 bytes) lowercases to i + combining dot (3 bytes),
    // ẞ (U+1E9E, 3 bytes) lowercases to ß (2 bytes),
    // K (U+212A, 3 bytes) lowercases to k (1 byte),
    // Ⱥ (U+023A, 2 bytes) lowercases to ⱥ (3 bytes).
    let md_path = dir.join("turkish.md");
    fs::write(&md_path, "İSTANBUL ẞTRASSE KELVIN ȺLPHA Hello World\n").unwrap();
    let mdown_path = dir.join("extra.mdown");
    fs::write(&mdown_path, "FindMe in mdown\n").unwrap();
    let mkd_path = dir.join("other.mkd");
    fs::write(&mkd_path, "findme in mkd\n").unwrap();
    let bin_path = dir.join("image.png");
    fs::write(&bin_path, b"\x89PNG\r\n\x1a\n\x00\x00hello").unwrap();

    // Case-insensitive literal search past Unicode byte-length-changing characters
    let hits = search_in_files_impl(
        &dir.to_string_lossy(),
        "hello",
        false,
        false,
        &[],
        None,
    )
    .unwrap();
    assert_eq!(hits.len(), 1);
    assert_eq!(hits[0].matches.len(), 1);
    let m = &hits[0].matches[0];
    assert_eq!(m.line, 1);
    // "İSTANBUL ẞTRASSE KELVIN ȺLPHA " = 30 chars -> 'H' is 1-based col 31
    assert_eq!(m.col, 31);
    assert_eq!(m.match_len, 5);

    // Regex mode honors case_sensitive flag
    let rx_insensitive = search_in_files_impl(
        &dir.to_string_lossy(),
        "hello\\s+world",
        false,
        true,
        &[],
        None,
    )
    .unwrap();
    assert_eq!(rx_insensitive.len(), 1);
    assert_eq!(rx_insensitive[0].matches[0].match_len, 11);

    let rx_sensitive = search_in_files_impl(
        &dir.to_string_lossy(),
        "hello\\s+world",
        true,
        true,
        &[],
        None,
    )
    .unwrap();
    assert!(rx_sensitive.is_empty());

    // Default extensions include .mdown and .mkd
    let ext_hits = search_in_files_impl(
        &dir.to_string_lossy(),
        "findme",
        false,
        false,
        &[],
        None,
    )
    .unwrap();
    assert_eq!(ext_hits.len(), 2);

    // Wildcard ["*"] searches all text files while skipping binary files and >2 MB files
    let huge_md = dir.join("huge.md");
    fs::write(&huge_md, vec![b'a'; (MAX_SEARCH_FILE_BYTES as usize) + 128]).unwrap();
    let any_hits = search_in_files_impl(
        &dir.to_string_lossy(),
        "hello",
        false,
        false,
        &["*".to_string()],
        None,
    )
    .unwrap();
    assert_eq!(any_hits.len(), 1);
    assert!(any_hits[0].path.ends_with("turkish.md"));

    // Huge file >2 MB is skipped even when it matches pattern
    let huge_hits = search_in_files_impl(
        &dir.to_string_lossy(),
        "aaaa",
        false,
        false,
        &[],
        None,
    )
    .unwrap();
    assert!(huge_hits.iter().all(|f| !f.path.ends_with("huge.md")));

    // Cancellation stops immediately
    let cancel = AtomicBool::new(true);
    let cancelled = search_in_files_impl(
        &dir.to_string_lossy(),
        "hello",
        false,
        false,
        &[],
        Some(&cancel),
    )
    .unwrap();
    assert!(cancelled.is_empty());

    let _ = fs::remove_dir_all(&dir);
}

#[test]
fn atomic_write_replaces_preserves_perms_and_leaves_no_tmp() {
    let dir = unique_temp_dir("atomic-write");
    let file_path = dir.join("note.md");

    atomic_write_bytes(&file_path, b"first version").unwrap();
    assert_eq!(fs::read_to_string(&file_path).unwrap(), "first version");

    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        fs::set_permissions(&file_path, fs::Permissions::from_mode(0o600)).unwrap();
    }

    atomic_write_bytes(&file_path, b"second version").unwrap();
    assert_eq!(fs::read_to_string(&file_path).unwrap(), "second version");

    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let mode = fs::metadata(&file_path).unwrap().permissions().mode() & 0o777;
        assert_eq!(mode, 0o600);
    }

    // No leftover .lame-tmp-* files
    let entries: Vec<String> = fs::read_dir(&dir)
        .unwrap()
        .flatten()
        .map(|e| e.file_name().to_string_lossy().to_string())
        .collect();
    assert_eq!(entries, vec!["note.md".to_string()]);

    // Writing into a non-existent directory fails cleanly without leaking temp files
    let missing = dir.join("no-such-dir").join("a.md");
    assert!(atomic_write_bytes(&missing, b"fail").is_err());

    let _ = fs::remove_dir_all(&dir);
}

#[test]
fn safe_write_target_blocks_traversal_symlinks_and_windows_verbatim() {
    // Traversal into /etc on non-existent files
    assert!(safe_write_target("/tmp/does-not-exist-xyz/../../etc/evil.txt").is_err());
    assert!(safe_write_target("/tmp/does-not-exist-xyz/../../../etc/evil.txt").is_err());
    // Direct blocked system prefixes
    assert!(safe_write_target("/etc/hosts").is_err());
    assert!(safe_write_target("/System/Library/evil").is_err());
    // Windows verbatim prefix \\?\ and traversal must not bypass C:\Windows blocklist
    assert!(safe_write_target(r"\\?\C:\Windows\System32\evil.dll").is_err());
    assert!(safe_write_target(r"\\?\c:\Program Files\evil.txt").is_err());
    assert!(safe_write_target(r"C:\Users\me\..\..\Windows\evil.txt").is_err());
    // Empty / NUL rejected
    assert!(safe_write_target("   ").is_err());
    assert!(safe_write_target("/tmp/a\0b.md").is_err());

    // Parent symlink pointing to /etc must be caught even for new non-existent child files
    #[cfg(unix)]
    {
        let dir = unique_temp_dir("symlink-guard");
        let link_to_etc = dir.join("etc_link");
        std::os::unix::fs::symlink("/etc", &link_to_etc).unwrap();
        let target_via_link = link_to_etc.join("new_evil_file.md");
        assert!(safe_write_target(&target_via_link.to_string_lossy()).is_err());

        // Dangling symlink pointing to /etc/nonexistent must also be caught
        let dangling = dir.join("dangling_etc");
        std::os::unix::fs::symlink("/etc/nonexistent_lame_probe", &dangling).unwrap();
        assert!(safe_write_target(&dangling.to_string_lossy()).is_err());

        // Safe user file in temp dir is allowed
        let ok_target = dir.join("valid.md");
        assert!(safe_write_target(&ok_target.to_string_lossy()).is_ok());

        let _ = fs::remove_dir_all(&dir);
    }
}

#[test]
fn read_file_binary_too_large_and_utf16_bom_decode() {
    let dir = unique_temp_dir("read-guards");

    // UTF-8 with BOM
    let utf8_bom = dir.join("utf8_bom.md");
    fs::write(&utf8_bom, b"\xEF\xBB\xBFHello \xE4\xB8\x96\xE7\x95\x8C").unwrap();
    assert_eq!(read_file_checked(&utf8_bom.to_string_lossy()).unwrap(), "Hello 世界");

    // UTF-16 LE with BOM (contains NUL bytes in ASCII code units — MUST NOT be rejected as binary!)
    let utf16_le = dir.join("utf16_le.md");
    let mut le_bytes = vec![0xFFu8, 0xFEu8];
    for unit in "Hi 中文".encode_utf16() {
        le_bytes.extend_from_slice(&unit.to_le_bytes());
    }
    fs::write(&utf16_le, &le_bytes).unwrap();
    assert_eq!(read_file_checked(&utf16_le.to_string_lossy()).unwrap(), "Hi 中文");

    // UTF-16 BE with BOM
    let utf16_be = dir.join("utf16_be.md");
    let mut be_bytes = vec![0xFEu8, 0xFFu8];
    for unit in "Hi 中文".encode_utf16() {
        be_bytes.extend_from_slice(&unit.to_be_bytes());
    }
    fs::write(&utf16_be, &be_bytes).unwrap();
    assert_eq!(read_file_checked(&utf16_be.to_string_lossy()).unwrap(), "Hi 中文");

    // Binary file with NUL byte -> structured Binary / E_BINARY error
    let bin_file = dir.join("photo.png");
    fs::write(&bin_file, b"\x89PNG\r\n\x1a\n\x00\x00\x00\rIHDR").unwrap();
    let err = read_file_checked(&bin_file.to_string_lossy()).unwrap_err();
    let parsed: serde_json::Value = serde_json::from_str(&err).unwrap();
    assert_eq!(parsed["kind"], "Binary");
    assert_eq!(parsed["code"], "E_BINARY");

    // UTF-32 LE BOM (FF FE 00 00) -> rejected as Binary instead of garbled UTF-16
    let utf32_file = dir.join("utf32.bin");
    fs::write(&utf32_file, b"\xFF\xFE\x00\x00A\x00\x00\x00").unwrap();
    let err32 = read_file_checked(&utf32_file.to_string_lossy()).unwrap_err();
    let parsed32: serde_json::Value = serde_json::from_str(&err32).unwrap();
    assert_eq!(parsed32["kind"], "Binary");

    // Huge file (>20 MB sparse/zeroed or plain 'a') -> structured TooLarge / E_TOO_LARGE
    let big_file = dir.join("huge.txt");
    {
        let f = fs::File::create(&big_file).unwrap();
        f.set_len(MAX_READ_FILE_BYTES + 1).unwrap();
    }
    let err_big = read_file_checked(&big_file.to_string_lossy()).unwrap_err();
    let parsed_big: serde_json::Value = serde_json::from_str(&err_big).unwrap();
    assert_eq!(parsed_big["kind"], "TooLarge");
    assert_eq!(parsed_big["code"], "E_TOO_LARGE");

    let _ = fs::remove_dir_all(&dir);
}

#[test]
fn create_exclusive_and_rename_no_silent_overwrite() {
    let dir = unique_temp_dir("rename-exclusive");
    let a = dir.join("a.md");
    let b = dir.join("b.md");

    // Exclusive create succeeds on new file, fails with AlreadyExists on second attempt
    create_file_exclusive_impl(&a.to_string_lossy(), Some("alpha")).unwrap();
    assert_eq!(fs::read_to_string(&a).unwrap(), "alpha");

    let dup_err = create_file_exclusive_impl(&a.to_string_lossy(), Some("wiped")).unwrap_err();
    let dup_json: serde_json::Value = serde_json::from_str(&dup_err).unwrap();
    assert_eq!(dup_json["kind"], "AlreadyExists");
    assert_eq!(dup_json["code"], "E_ALREADY_EXISTS");
    // Original content untouched!
    assert_eq!(fs::read_to_string(&a).unwrap(), "alpha");

    // Traversal rejected in create_file_exclusive and rename_path
    let trav = format!("{}/../escape.md", dir.display());
    assert!(create_file_exclusive_impl(&trav, Some("")).is_err());
    assert!(rename_path_impl(&a.to_string_lossy(), &trav, false).is_err());

    // Rename refuses silent overwrite when destination exists and overwrite=false
    create_file_exclusive_impl(&b.to_string_lossy(), Some("beta")).unwrap();
    let ov_err = rename_path_impl(&a.to_string_lossy(), &b.to_string_lossy(), false).unwrap_err();
    let ov_json: serde_json::Value = serde_json::from_str(&ov_err).unwrap();
    assert_eq!(ov_json["kind"], "AlreadyExists");
    assert_eq!(fs::read_to_string(&a).unwrap(), "alpha");
    assert_eq!(fs::read_to_string(&b).unwrap(), "beta");

    // Explicit overwrite=true succeeds
    rename_path_impl(&a.to_string_lossy(), &b.to_string_lossy(), true).unwrap();
    assert!(!a.exists());
    assert_eq!(fs::read_to_string(&b).unwrap(), "alpha");

    // Case-only rename (b.md -> B.md) succeeds even with overwrite=false (same inode on case-insensitive FS)
    let b_upper = dir.join("B.md");
    rename_path_impl(&b.to_string_lossy(), &b_upper.to_string_lossy(), false).unwrap();
    assert_eq!(fs::read_to_string(&b_upper).unwrap(), "alpha");

    let _ = fs::remove_dir_all(&dir);
}

#[test]
fn open_target_validation_and_query_strip() {
    // Allowed URLs
    assert!(validate_open_target("https://example.com/docs?q=1#top").is_ok());
    assert!(validate_open_target("http://localhost:8080/test").is_ok());
    assert!(validate_open_target("mailto:user@example.com").is_ok());

    // Blocked schemes & control chars
    assert!(validate_open_target("javascript:alert(1)").is_err());
    assert!(validate_open_target("cmd://calc").is_err());
    assert!(validate_open_target("data:text/html,<script>alert(1)</script>").is_err());
    assert!(validate_open_target("https://example.com/\r\ncalc").is_err());
    assert!(validate_open_target("   ").is_err());

    // Local executable blocked, normal file allowed
    let dir = unique_temp_dir("open-target");
    let html = dir.join("export.html");
    let bat = dir.join("evil.bat");
    fs::write(&html, "<h1>hi</h1>").unwrap();
    fs::write(&bat, "echo pwned").unwrap();
    assert!(validate_open_target(&html.to_string_lossy()).is_ok());
    assert!(validate_open_target(&bat.to_string_lossy()).is_err());

    // Query & fragment stripping helper
    assert_eq!(
        strip_url_query_fragment("https://cdn.example.com/pic.png?width=800#frag"),
        "https://cdn.example.com/pic.png"
    );
    assert_eq!(
        strip_url_query_fragment("/tmp/pic.webp#hash?q=1"),
        "/tmp/pic.webp"
    );

    let _ = fs::remove_dir_all(&dir);
}

#[test]
fn list_dir_sorts_before_truncating_and_respects_show_hidden() {
    let dir = unique_temp_dir("list-dir");
    fs::write(dir.join("zebra.md"), "").unwrap();
    fs::write(dir.join("alpha.md"), "").unwrap();
    fs::write(dir.join("middle.md"), "").unwrap();
    fs::write(dir.join(".gitignore"), "").unwrap();
    fs::create_dir(dir.join("beta_dir")).unwrap();
    fs::create_dir(dir.join(".github")).unwrap();
    fs::create_dir(dir.join(".git")).unwrap();

    // show_hidden=false hides dotfiles, truncating at 2 keeps dirs first then 'alpha.md'
    let listed = list_dir_impl(&dir.to_string_lossy(), false, 2).unwrap();
    assert!(listed.truncated);
    assert_eq!(listed.entries.len(), 2);
    assert_eq!(listed.entries[0].name, "beta_dir");
    assert_eq!(listed.entries[1].name, "alpha.md");

    // show_hidden=true includes .github and .gitignore but still excludes .git
    let listed_hidden = list_dir_impl(&dir.to_string_lossy(), true, 100).unwrap();
    assert!(!listed_hidden.truncated);
    let names: Vec<&str> = listed_hidden.entries.iter().map(|e| e.name.as_str()).collect();
    assert!(names.contains(&".github"));
    assert!(names.contains(&".gitignore"));
    assert!(!names.contains(&".git"));

    let _ = fs::remove_dir_all(&dir);
}

#[test]
fn watch_event_filter_skips_noise_dirs_and_tmp_files() {
    let root = Path::new("/ws/project");
    let make_ev = |kind: NotifyEventKind, paths: Vec<PathBuf>| NotifyEvent {
        kind,
        paths,
        attrs: Default::default(),
    };

    assert!(!should_emit_watch_event(
        root,
        &make_ev(
            NotifyEventKind::Modify(notify::event::ModifyKind::Any),
            vec![root.join(".git/index.lock")],
        )
    ));
    assert!(!should_emit_watch_event(
        root,
        &make_ev(
            NotifyEventKind::Create(notify::event::CreateKind::File),
            vec![root.join("node_modules/pkg/index.js")],
        )
    ));
    assert!(!should_emit_watch_event(
        root,
        &make_ev(
            NotifyEventKind::Modify(notify::event::ModifyKind::Any),
            vec![root.join("target/debug/app")],
        )
    ));
    assert!(!should_emit_watch_event(
        root,
        &make_ev(
            NotifyEventKind::Create(notify::event::CreateKind::File),
            vec![root.join(".lame-tmp-123-0.tmp")],
        )
    ));
    assert!(!should_emit_watch_event(
        root,
        &make_ev(
            NotifyEventKind::Access(notify::event::AccessKind::Any),
            vec![root.join("README.md")],
        )
    ));
    // Real markdown edit passes through even if workspace itself sits under a parent named "target"
    let nested_root = Path::new("/Users/me/target/notes");
    assert!(should_emit_watch_event(
        nested_root,
        &make_ev(
            NotifyEventKind::Modify(notify::event::ModifyKind::Any),
            vec![nested_root.join("chapter1.md")],
        )
    ));
}
