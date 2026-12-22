use crate::{diagnostics as diag, fs_ops, recovery as rec};
use serde_json::{json, Value};
use std::fs;
use tempfile::tempdir;

fn kind(error: String) -> String {
    let v: Value = serde_json::from_str(&error).unwrap();
    assert!(!v["message"].as_str().unwrap().is_empty());
    v["kind"].as_str().unwrap().to_owned()
}

fn draft(id: &str, doc: &str, updated: u64) -> rec::DraftSnapshotInput {
    serde_json::from_value(json!({
        "draftId":id,"tabId":"tab1","path":null,"name":"笔记","doc":doc,
        "savedDocHash":"old","baseMtime":123,"updatedAt":updated
    }))
    .unwrap()
}

#[test]
fn trash_preflight_and_permanent_delete_reject_invalid_targets() {
    let root = tempdir().unwrap();
    let file = root.path().join("note.md");
    let path = file.to_str().unwrap();
    assert_eq!(kind(fs_ops::trash_path_impl(path).unwrap_err()), "NotFound");
    fs::write(&file, "keep").unwrap();
    assert_eq!(fs_ops::trash_target(path).unwrap(), file);
    let jump = root.path().join("other/../note.md");
    for bad in [
        "",
        "/",
        "/System/fm-trash-test",
        "C:/Windows/fm-trash-test",
        "x\0y",
        jump.to_str().unwrap(),
    ] {
        assert!(fs_ops::trash_target(bad).is_err());
    }
    fs::create_dir(root.path().join("other")).unwrap();
    assert!(fs_ops::remove_path(jump.to_str().unwrap().to_owned()).is_err());
    assert_eq!(fs::read_to_string(&file).unwrap(), "keep");
}

#[cfg(unix)]
#[test]
fn trash_preflight_preserves_link_identity_and_rejects_protected_links() {
    use std::os::unix::fs::symlink;
    let root = tempdir().unwrap();
    let target = root.path().join("target");
    let link = root.path().join("link");
    symlink(&target, &link).unwrap();
    let path = link.to_str().unwrap();
    assert_eq!(fs_ops::trash_target(path).unwrap(), link);
    fs::write(&target, "untouched").unwrap();
    assert_eq!(fs_ops::trash_target(path).unwrap(), link);
    let system = root.path().join("system");
    symlink("/usr", &system).unwrap();
    assert!(fs_ops::trash_target(system.to_str().unwrap()).is_err());
    assert_eq!(fs::read_to_string(target).unwrap(), "untouched");
}

#[cfg(target_os = "macos")]
#[test]
fn missing_finder_bridge_preserves_file() {
    // Exercise trash 5's real process-launch failure in an isolated child.
    const CHILD: &str = "LAME_TEST_NO_FINDER";
    let tmp = tempdir().unwrap();
    if std::env::var_os(CHILD).is_none() {
        let output = std::process::Command::new(std::env::current_exe().unwrap())
            .args([
                "--exact",
                "safety_tests::missing_finder_bridge_preserves_file",
            ])
            .env(CHILD, "1")
            .env("PATH", tmp.path())
            .output()
            .unwrap();
        assert!(output.status.success(), "{output:?}");
        assert!(String::from_utf8(output.stdout)
            .unwrap()
            .contains("1 passed"));
        return;
    }
    let file = tmp.path().join("note");
    fs::write(&file, "preserved").unwrap();
    assert_eq!(
        kind(fs_ops::trash_path_impl(file.to_str().unwrap()).unwrap_err()),
        "TrashUnavailable"
    );
    assert_eq!(fs::read_to_string(file).unwrap(), "preserved");
}

#[test]
fn draft_roundtrip_replacement_order_and_wire_format() {
    let tmp = tempdir().unwrap();
    let dir = tmp.path().join("drafts");
    assert!(rec::list(&dir).unwrap().drafts.is_empty());
    rec::save(&dir, draft("A-1", "old", 1)).unwrap();
    rec::save(&dir, draft("B_2", "", 2)).unwrap();
    rec::save(&dir, draft("A-1", "😀一\n", 3)).unwrap();
    let result = serde_json::to_value(rec::list(&dir).unwrap()).unwrap();
    assert_eq!(result["uncleanExit"], false);
    assert_eq!(
        result["drafts"][0],
        json!({
            "draftId":"A-1","tabId":"tab1","path":null,"name":"笔记","doc":"😀一\n",
            "savedDocHash":"old","baseMtime":123,"updatedAt":3,"bytes":8,"schemaVersion":1
        })
    );
    assert_eq!(result["drafts"][1]["doc"], "");
    assert_eq!(fs::read_dir(&dir).unwrap().count(), 2);
    rec::delete(&dir, "A-1").unwrap();
    rec::delete(&dir, "A-1").unwrap();
    assert_eq!(rec::list(&dir).unwrap().drafts.len(), 1);
}

#[test]
fn draft_ids_bytes_and_rejected_updates_leave_previous_data() {
    let tmp = tempdir().unwrap();
    let dir = tmp.path();
    for id in [
        "",
        "../x",
        "/a",
        "a/b",
        "a\\b",
        "a.b",
        "汉",
        "a ",
        "\0",
        "session.lock",
        &"a".repeat(65),
    ] {
        assert_eq!(
            kind(rec::save(dir, draft(id, "", 0)).unwrap_err()),
            "InvalidDraftId"
        );
        assert_eq!(kind(rec::delete(dir, id).unwrap_err()), "InvalidDraftId");
    }
    assert_eq!(fs::read_dir(dir).unwrap().count(), 0);
    let id = "z".repeat(64);
    rec::save(dir, draft(&id, "keep", 1)).unwrap();
    let mut large = draft(&id, "", 2);
    large.doc = "é".repeat(rec::MAX_DRAFT_BYTES / 2 + 1);
    assert_eq!(kind(rec::save(dir, large).unwrap_err()), "TooLarge");
    assert_eq!(rec::list(dir).unwrap().drafts[0].draft.doc, "keep");
}

#[test]
fn draft_exact_limit_roundtrips_and_aliases_do_not_erase_other_ids() {
    let tmp = tempdir().unwrap();
    let dir = tmp.path();
    let mut full = draft("Limit", "", 1);
    full.doc = "é".repeat(rec::MAX_DRAFT_BYTES / 2);
    rec::save(dir, full).unwrap();
    rec::delete(dir, "limit").unwrap();
    let inv = rec::list(dir).unwrap();
    assert_eq!(inv.drafts[0].bytes, rec::MAX_DRAFT_BYTES);
    assert_eq!(inv.drafts[0].draft.doc.len(), rec::MAX_DRAFT_BYTES);
    if dir.join("limit.json").exists() {
        assert_eq!(
            kind(rec::save(dir, draft("limit", "small", 2)).unwrap_err()),
            "AlreadyExists"
        );
    }
}

#[test]
fn draft_quota_serializes_concurrent_writers_without_evicting() {
    let tmp = tempdir().unwrap();
    let dir = tmp.path();
    rec::start(dir, "active".into()).unwrap();
    for i in 1..rec::MAX_DRAFT_FILES {
        rec::save(dir, draft(&format!("d{i}"), "first", 1)).unwrap();
    }
    let mut outcomes = std::thread::scope(|s| {
        let a = s.spawn(|| rec::save(dir, draft("extra1", "one", 1)));
        let b = s.spawn(|| rec::save(dir, draft("extra2", "two", 1)));
        vec![a.join().unwrap(), b.join().unwrap()]
    });
    assert_eq!(outcomes.iter().filter(|r| r.is_ok()).count(), 1);
    assert_eq!(
        kind(outcomes.drain(..).find_map(Result::err).unwrap()),
        "DraftLimit"
    );
    rec::save(dir, draft("d1", "new", 3)).unwrap();
    let inventory = rec::list(dir).unwrap();
    assert_eq!(inventory.drafts.len(), 100);
    assert_eq!(inventory.drafts[0].draft.doc, "new");
    rec::delete(dir, "d1").unwrap();
    rec::save(dir, draft("last", "fits", 4)).unwrap();
}

#[test]
fn unclean_sentinel_damaged_records_and_stale_session_exit() {
    let tmp = tempdir().unwrap();
    let dir = tmp.path();
    assert!(!rec::start(dir, "old".into()).unwrap());
    let old = rec::list(dir).unwrap();
    assert!(old.unclean_exit);
    let prev = old.previous_session.unwrap();
    assert_eq!(prev.session_id, "old");
    assert_eq!(prev.pid, std::process::id());
    assert!(prev.started_at > 0);
    assert!(rec::start(dir, "new".into()).unwrap());
    assert_eq!(
        kind(rec::clean_exit(dir, "old").unwrap_err()),
        "SessionMismatch"
    );
    rec::save(dir, draft("keep", "abc", 4)).unwrap();
    let good = dir.join("keep.json");
    fs::copy(&good, dir.join("other.json")).unwrap();
    fs::write(dir.join("broken.json"), b"{broken").unwrap();
    fs::write(dir.join("session.lock.json"), b"{").unwrap();
    fs::write(dir.join("unrelated.txt"), "ok").unwrap();
    for (id, field) in [("future", "schemaVersion"), ("wrong", "bytes")] {
        let mut bad: Value = serde_json::from_slice(&fs::read(&good).unwrap()).unwrap();
        bad["draftId"] = json!(id);
        bad[field] = json!(99);
        fs::write(dir.join(format!("{id}.json")), bad.to_string()).unwrap();
    }
    let inv = rec::list(dir).unwrap();
    assert!(inv.unclean_exit && inv.previous_session.is_none());
    assert_eq!(inv.drafts.len(), 1);
    assert_eq!(
        inv.corrupt_files,
        [
            "session.lock.json",
            "broken.json",
            "future.json",
            "other.json",
            "wrong.json"
        ]
    );
    assert!(rec::start(dir, "next".into()).unwrap());
    rec::clear(dir).unwrap();
    let inv = rec::list(dir).unwrap();
    assert!(inv.drafts.is_empty() && inv.corrupt_files.is_empty() && inv.unclean_exit);
    assert!(dir.join("unrelated.txt").exists());
    rec::clean_exit(dir, "next").unwrap();
    rec::clean_exit(dir, "next").unwrap();
    assert!(!rec::list(dir).unwrap().unclean_exit);
}

#[test]
fn secrets_redacted_before_log_summary_and_export() {
    let tmp = tempdir().unwrap();
    let dir = tmp.path().join("logs");
    assert_eq!(diag::summary(&dir).unwrap().file_count, 0);
    for sample in [
        "Bearer token.secret.123",
        "bEaReR abc-123",
        "sk-1234567890_-",
        "AIza12345678901234567890",
        "apiKey:abcdef",
        "api-key = value",
        "api_key = Bearer private-token",
        "apiKey='partial token",
        "Bearer 'quoted.secret'",
        "api_key: 'private text'",
        "Authorization: Basic abcdef",
        r#""api_key":"token-data""#,
    ] {
        assert_eq!(
            diag::redact_sensitive(sample).trim_start_matches('"'),
            "[REDACTED]",
            "{sample}"
        );
    }
    diag::log(
        &dir,
        "warn",
        "sk-012345678912",
        "Bearer secret.value\nline2\r\n\0",
        Some("api_key=privatekey"),
    )
    .unwrap();
    let raw = fs::read_to_string(dir.join("lame.log")).unwrap();
    assert_eq!(raw.lines().count(), 1);
    assert_eq!(raw.matches("[REDACTED]").count(), 3);
    assert!(raw.contains("[WARN]") && raw.contains("line2"));
    assert!(!raw.contains('\0'));
    let legacy = "Authorization: Basic raw-secret\nolder entry\n";
    fs::write(dir.join("lame.log.1"), legacy).unwrap();
    let summary = diag::summary(&dir).unwrap();
    assert_eq!(summary.file_count, 2);
    assert_eq!(summary.total_bytes, (legacy.len() + raw.len()) as u64);
    assert_eq!(summary.recent_entries[0], "[REDACTED]");
    let report = tmp.path().join("report.txt");
    fs::write(&report, "replace this").unwrap();
    let result = diag::export(&dir, report.to_str().unwrap()).unwrap();
    let text = fs::read_to_string(&report).unwrap();
    assert_eq!(result.bytes, text.len());
    assert_eq!(result.path, report.to_str().unwrap());
    for field in [
        env!("CARGO_PKG_VERSION"),
        std::env::consts::OS,
        std::env::consts::ARCH,
        "Files: 2",
        "older entry",
        "line2",
    ] {
        assert!(text.contains(field), "{field}");
    }
    for secret in [
        "secret.value",
        "012345678912",
        "privatekey",
        "raw-secret",
        "replace this",
    ] {
        assert!(!text.contains(secret));
    }
    for dest in [
        "/System/lame-diagnostics.txt",
        "../leak",
        "",
        dir.join("lame.log").to_str().unwrap(),
    ] {
        assert!(diag::export(&dir, dest).is_err());
    }
    let missing = tmp.path().join("missing/report.txt");
    assert_eq!(
        kind(diag::export(&dir, missing.to_str().unwrap()).unwrap_err()),
        "NotFound"
    );
}

#[test]
fn rotation_caps_three_generations_and_preserves_other_files() {
    let tmp = tempdir().unwrap();
    let dir = tmp.path();
    let main = dir.join("lame.log");
    for round in 0..3 {
        let mut body = format!("generation-{round}\n");
        body.push_str(&"x".repeat(diag::LOG_LIMIT - body.len() - 1));
        body.push('\n');
        fs::write(&main, body).unwrap();
        diag::log(dir, "info", "rotate", "new", None).unwrap();
        assert!(fs::metadata(&main).unwrap().len() < 128);
    }
    assert!(fs::read_to_string(dir.join("lame.log.1"))
        .unwrap()
        .starts_with("generation-2"));
    assert!(fs::read_to_string(dir.join("lame.log.2"))
        .unwrap()
        .starts_with("generation-1"));
    assert!(!dir.join("lame.log.3").exists());
    let summary = diag::summary(dir).unwrap();
    assert_eq!(summary.file_count, 3);
    assert!(summary.total_bytes <= (3 * diag::LOG_LIMIT) as u64);
    fs::write(dir.join("keep.txt"), "keep").unwrap();
    diag::clear(dir).unwrap();
    assert_eq!(diag::summary(dir).unwrap().total_bytes, 0);
    assert_eq!(fs::read_dir(dir).unwrap().count(), 1);
}

#[test]
fn concurrent_log_records_are_whole_utf8_and_recent_is_bounded() {
    let tmp = tempdir().unwrap();
    let dir = tmp.path();
    diag::log(dir, "info", "unicode", &"🙂".repeat(2048), None).unwrap();
    let raw = fs::read_to_string(dir.join("lame.log")).unwrap();
    assert!((diag::LINE_LIMIT - 3..=diag::LINE_LIMIT).contains(&raw.len()));
    std::thread::scope(|scope| {
        for i in 0..4 {
            scope.spawn(move || {
                for j in 0..25 {
                    diag::log(dir, "error", "worker", &format!("entry-{i}-{j}"), None).unwrap();
                }
            });
        }
    });
    let raw = fs::read_to_string(dir.join("lame.log")).unwrap();
    assert_eq!(raw.lines().count(), 101);
    let summary = diag::summary(dir).unwrap();
    assert_eq!(
        summary.recent_entries,
        raw.lines().skip(21).collect::<Vec<_>>()
    );
    assert!(summary
        .recent_entries
        .iter()
        .all(|s| s.contains("[ERROR] [worker] entry-")));
}

#[cfg(unix)]
#[test]
fn private_stores_never_follow_symlinks() {
    use std::os::unix::fs::symlink;
    let tmp = tempdir().unwrap();
    let dir = tmp.path();
    let other = dir.join("other");
    fs::write(&other, "keep").unwrap();
    symlink(&other, dir.join("a.json")).unwrap();
    symlink(&other, dir.join("lame.log")).unwrap();
    assert_eq!(rec::list(dir).unwrap().corrupt_files, ["a.json"]);
    assert_eq!(
        kind(rec::save(dir, draft("a", "replace", 1)).unwrap_err()),
        "PermissionDenied"
    );
    assert_eq!(
        kind(diag::log(dir, "warn", "app", "oops", None).unwrap_err()),
        "PermissionDenied"
    );
    assert!(diag::summary(dir).is_err());
    let export_link = dir.join("export.txt");
    symlink(&other, &export_link).unwrap();
    assert!(diag::export(&dir.join("reports"), export_link.to_str().unwrap()).is_err());
    let alias = dir.join("alias");
    symlink(dir, &alias).unwrap();
    assert!(rec::clear(&alias).is_err());
    assert!(diag::clear(&alias).is_err());
    assert_eq!(fs::read_to_string(&other).unwrap(), "keep");
}

#[test]
fn panic_hook_records_location_and_chains_previous_hook() {
    const CHILD: &str = "LAME_TEST_PANIC_DIR";
    if let Some(dir) = std::env::var_os(CHILD) {
        diag::install_panic_hook();
        diag::set_log_dir(dir.into()).unwrap();
        panic!("test-panic Bearer marker.secret");
    }
    let root = tempdir().unwrap();
    let output = std::process::Command::new(std::env::current_exe().unwrap())
        .args([
            "--exact",
            "safety_tests::panic_hook_records_location_and_chains_previous_hook",
            "--nocapture",
        ])
        .env(CHILD, root.path())
        .output()
        .unwrap();
    assert!(!output.status.success());
    assert!(String::from_utf8_lossy(&output.stderr).contains("test-panic"));
    let entry = fs::read_to_string(root.path().join("lame.log")).unwrap();
    assert!(
        entry.contains("[PANIC] [rust] test-panic [REDACTED]") && entry.contains("safety_tests.rs")
    );
    assert!(!entry.contains("marker.secret"));
}
