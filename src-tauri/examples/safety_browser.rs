//! Line-oriented transport for tests/safety-browser.mjs. Only the application
//! directory and native dialogs are supplied by the harness. No desktop state.
#![allow(dead_code)]
#[path = "../src/diagnostics.rs"]
mod diagnostics;
#[path = "../src/fs_ops.rs"]
mod fs_ops;
#[path = "../src"]
mod backend {
    pub(crate) mod path_safety;
}
use backend::path_safety;
#[path = "../src/private_store.rs"]
mod private_store;
#[path = "../src/recovery.rs"]
mod recovery;

mod transport {
    include!("../src/history.rs");
    use crate::{diagnostics, fs_ops, recovery};

    use serde_json::json;
    use std::io::{self, BufRead};
    use std::path::Path;

    fn dispatch(root: &Path, repo: &Repository, cmd: &str, args: Value) -> Result<Value, String> {
        let drafts = root.join("drafts");
        let logs = root.join("logs");
        let field = |key: &str| args[key].as_str().ok_or_else(|| format!("Missing {key}"));
        let path = |key| {
            let name = field(key)?;
            if Path::new(name).file_name().and_then(|part| part.to_str()) != Some(name) {
                return Err(format!("Invalid test path {name}"));
            }
            Ok(root.join(name).to_string_lossy().into_owned())
        };
        Ok(match cmd {
            "recovery_save_draft" => {
                let input =
                    serde_json::from_value(args["draft"].clone()).map_err(|e| e.to_string())?;
                recovery::save(&drafts, input)?;
                Value::Null
            }
            "recovery_list_drafts" => json!(recovery::list(&drafts)?),
            "recovery_delete_draft" => {
                recovery::delete(&drafts, field("draftId")?)?;
                Value::Null
            }
            "recovery_mark_session_start" => {
                json!(recovery::start(&drafts, field("sessionId")?.into())?)
            }
            "recovery_mark_clean_exit" => {
                recovery::clean_exit(&drafts, field("sessionId")?)?;
                Value::Null
            }
            "diag_log" => {
                diagnostics::log(
                    &logs,
                    field("level")?,
                    field("source")?,
                    field("message")?,
                    args["detail"].as_str(),
                )?;
                Value::Null
            }
            "diag_summary" => json!(diagnostics::summary(&logs)?),
            "diag_clear" => {
                diagnostics::clear(&logs)?;
                Value::Null
            }
            "diag_export" => json!(diagnostics::export(&logs, &path("destPath")?)?),
            "file_meta" => json!(fs_ops::file_meta(path("path")?)?),
            "read_file" => json!(fs_ops::read_file_checked(&path("path")?)?),
            "write_file" => {
                fs_ops::write_file(path("path")?, field("content")?.into())?;
                Value::Null
            }
            "create_file_exclusive" => {
                fs_ops::create_file_exclusive_impl(&path("path")?, Some(field("content")?))?;
                Value::Null
            }
            "rename_path" => {
                fs_ops::rename_path_impl(&path("from")?, &path("to")?, false)?;
                Value::Null
            }
            "remove_path" => {
                fs_ops::remove_path(path("path")?)?;
                Value::Null
            }
            "history_record" => json!(record_in_repo(
                repo,
                field("docKey")?,
                field("doc")?,
                field("label")?,
                args.get("meta")
            )?),
            "history_rename" => json!(rename_in_repo(
                repo,
                field("oldDocKey")?,
                field("newDocKey")?
            )?),
            "history_list" => json!(list_in_repo(repo, field("docKey")?)?),
            "history_doc" => json!(doc_in_repo(repo, field("commitId")?)?),
            _ => return Err(format!("Unexpected IPC {cmd}")),
        })
    }

    pub fn run() -> Result<(), Box<dyn std::error::Error>> {
        let dir = tempfile::tempdir()?;
        let repo = Repository::init_bare(dir.path().join("history"))?;
        for line in io::stdin().lock().lines() {
            let (cmd, args): (String, Value) = serde_json::from_str(&line?)?;
            let result = dispatch(dir.path(), &repo, &cmd, args);
            println!("{}", serde_json::to_string(&result)?);
        }
        Ok(())
    }
}

fn main() -> Result<(), Box<dyn std::error::Error>> {
    transport::run()
}
