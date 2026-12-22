use crate::fs_ops::{move_file_in_root as move_in, write_file_exclusive_in_root as write_in};
use std::fs;
use std::path::Path;
use std::sync::{Arc, Barrier};

fn path(p: &Path) -> String {
    p.to_str().unwrap().to_owned()
}

#[test]
fn workspace_exclusive_write_and_move() {
    let ws = tempfile::tempdir().unwrap();
    let root = path(ws.path());
    let file = ws.path().join("hello.md");
    write_in(root.clone(), path(&file), "原文".into(), false).unwrap();
    assert!(move_in(root.clone(), path(&file), path(&file), false).is_err());
    for dest in ["../x", "sub/../../x", r"..\x"] {
        assert!(write_in(root.clone(), dest.into(), "x".into(), true).is_err());
        assert!(move_in(root.clone(), path(&file), dest.into(), true).is_err());
    }
    assert!(move_in(root.clone(), path(&file), "dir/hello.md".into(), false).is_err());
    assert!(write_in(root.clone(), "dir/a".into(), "x".into(), false).is_err());
    assert!(!ws.path().join("dir").exists());
    move_in(root.clone(), path(&file), "dir/sub/hello.md".into(), true).unwrap();
    assert!(!file.exists());
    let moved = ws.path().join("dir/sub/hello.md");
    assert!(write_in(root.clone(), path(&moved), "bad".into(), true)
        .unwrap_err()
        .contains("AlreadyExists"));
    fs::write(&file, "another").unwrap();
    assert!(move_in(root, path(&file), path(&moved), true).is_err());
    assert_eq!(fs::read_to_string(file).unwrap(), "another");
    assert_eq!(fs::read_to_string(moved).unwrap(), "原文");
    assert_eq!(fs::read_dir(ws.path().join("dir/sub")).unwrap().count(), 1);
}

#[cfg(unix)]
#[test]
fn workspace_forbids_symlink_escapes() {
    use std::os::unix::fs::symlink;
    let ws = tempfile::tempdir().unwrap();
    let out = tempfile::tempdir().unwrap();
    let root = path(ws.path());
    fs::write(out.path().join("src"), "private").unwrap();
    fs::write(ws.path().join("src"), "note").unwrap();
    symlink(out.path(), ws.path().join("escape")).unwrap();
    symlink(out.path().join("src"), ws.path().join("file")).unwrap();
    symlink(out.path().join("missing"), ws.path().join("dangling")).unwrap();
    for target in [
        "escape/new/x",
        "file",
        "dangling",
        "dangling/x",
        &path(&out.path().join("x")),
    ] {
        assert!(write_in(root.clone(), target.into(), "bad".into(), true).is_err());
        assert!(move_in(root.clone(), "src".into(), target.into(), true).is_err());
    }
    for source in ["escape/src", "file", "../src"] {
        assert!(move_in(root.clone(), source.into(), "renamed".into(), true).is_err());
    }
    assert_eq!(fs::read_dir(out.path()).unwrap().count(), 1);
    assert_eq!(
        fs::read_to_string(out.path().join("src")).unwrap(),
        "private"
    );
    assert!(ws.path().join("src").exists());
}

#[test]
#[cfg(unix)]
fn workspace_pins_real_parent_during_link_swap() {
    use crate::path_safety::WorkspaceRoot;
    use std::os::unix::fs::symlink;
    let ws = tempfile::tempdir().unwrap();
    let outside = tempfile::tempdir().unwrap();
    let parent = ws.path().join("exports");
    let original = ws.path().join("original");
    fs::create_dir(&parent).unwrap();
    symlink(&parent, ws.path().join("inside")).unwrap();
    let root = WorkspaceRoot::new(&path(ws.path())).unwrap();
    let output = root.file("inside/result.html", false).unwrap();
    fs::rename(&parent, &original).unwrap();
    symlink(outside.path(), &parent).unwrap();
    output.write(b"content").unwrap();
    assert_eq!(fs::read(original.join("result.html")).unwrap(), b"content");
    assert!(!outside.path().join("result.html").exists());
    assert!(root.file("inside/next.html", true).is_err());
}

#[test]
fn workspace_concurrent_publish_has_one_winner_no_temp_leak() {
    for moving in [false, true] {
        let ws = tempfile::tempdir().unwrap();
        let barrier = Arc::new(Barrier::new(8));
        let handles: Vec<_> = (0..8)
            .map(|i| {
                let start = barrier.clone();
                let root = path(ws.path());
                let src = format!("{i}.md");
                if moving {
                    fs::write(ws.path().join(&src), &src).unwrap();
                }
                std::thread::spawn(move || {
                    start.wait();
                    let dest = "nested/out".to_owned();
                    let res = if moving {
                        move_in(root, src.clone(), dest, true)
                    } else {
                        write_in(root, dest, src.clone(), true)
                    };
                    (src, res)
                })
            })
            .collect();
        let results: Vec<_> = handles.into_iter().map(|h| h.join().unwrap()).collect();
        let winner = fs::read_to_string(ws.path().join("nested/out")).unwrap();
        assert_eq!(results.iter().filter(|(_, r)| r.is_ok()).count(), 1);
        for (src, res) in results {
            assert_eq!(res.is_ok(), winner == src);
            if moving {
                assert_eq!(ws.path().join(src).exists(), res.is_err());
            }
        }
        assert_eq!(fs::read_dir(ws.path().join("nested")).unwrap().count(), 1);
    }
}

#[test]
fn workspace_reads_only_local_images() {
    use crate::fs_ops::read_image_in_root;
    use base64::Engine;
    let dir = tempfile::tempdir().unwrap();
    let root = path(dir.path());
    let png = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/aZkAAAAASUVORK5CYII=";
    let bytes = base64::engine::general_purpose::STANDARD.decode(png).unwrap();
    fs::write(dir.path().join("pixel.png"), bytes).unwrap();
    fs::write(dir.path().join("text.png"), "not an image").unwrap();
    assert_eq!(read_image_in_root(root.clone(), "pixel.png".into()).unwrap(), format!("data:image/png;base64,{png}"));
    assert!(read_image_in_root(root.clone(), "text.png".into()).is_err());
    assert!(read_image_in_root(root.clone(), "../pixel.png".into()).is_err());
    #[cfg(unix)]
    {
        let outside = tempfile::tempdir().unwrap();
        std::os::unix::fs::symlink(dir.path(), outside.path().join("link")).unwrap();
        assert!(read_image_in_root(path(outside.path()), "link/pixel.png".into()).is_err());
    }
}
