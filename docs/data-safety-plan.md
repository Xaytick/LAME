# LAME 数据安全与防丢闭环（Data Safety & Resilience Suite）实施计划

> 状态：已规划，准备分两阶段交由 Codex 执行（`safety-01` 后端原语与单测 → `safety-02` 前端交互、宿主接入与端到端测试）。

## 目标与范围

补齐桌面端编辑器上线前最关键的数据安全与容错底线，共 4 大模块：

1. **安全删除进系统回收站（OS Trash）**：文件树删除默认移至系统废纸篓/回收站，绝不静默永久删除。
2. **未保存草稿磁盘 WAL 与崩溃恢复（Durable Draft WAL & Crash Recovery）**：在 AppData 私有目录使用原子写入维护草稿快照与会话哨兵，突破 `localStorage` 容量限制；异常退出或存在孤立未恢复草稿时提供可视化恢复弹窗与 Diff 预览。
3. **外部变更四向冲突 Diff 弹窗（4-Way External Change & Deletion Resolver）**：当脏标签对应的磁盘文件被外部修改或删除时，提供复用 `buildDiffView` 的可视化冲突解决弹窗与非阻塞顶部横幅。
4. **本地滚动诊断日志与脱敏导出（Local Rolling Diagnostics）**：Rust 滚动日志 + `panic` 钩子 + 前端全局未捕获异常上报 + 密钥脱敏，并在设置页和命令面板提供一键导出诊断报告。

---

## 阶段一（`safety-01`）：Rust 后端安全原语、IPC 封装与单元测试

### 1.1 系统回收站命令（`src-tauri/Cargo.toml`、`src-tauri/src/fs_ops.rs`）
- 在 `src-tauri/Cargo.toml` 添加依赖：`trash = "5"`。
- 在 `src-tauri/src/fs_ops.rs` 新增 `trash_path_impl(path: &str) -> Result<(), String>` 与 `#[tauri::command] pub fn trash_path(path: String) -> Result<(), String>`：
  - 先执行 `validate_path_segment(&path)?` 与 `safe_write_target(&path)?` 拦截系统目录、`..` 穿越与非法路径。
  - 使用 `fs::symlink_metadata(&path)` 检查目标存在性：不存在时返回结构化 `io_error_json("NotFound", &path, "目标不存在")`。
  - 调用 `trash::delete(&path)`；失败时返回结构化 JSON 错误（`kind: "TrashUnavailable"` 或对应 `io_err_kind`），**严禁在 Rust 侧静默回退到 `fs::remove_file`/`remove_dir_all`**。
  - 保留原有 `remove_path` 命令（补充 `validate_path_segment(&path)?` 校验），仅供跨卷移动内部回退或用户二次显式确认后调用。
- 单元测试（`#[cfg(test)]`）：验证不存在路径返回 `NotFound` JSON、系统路径被拒绝、普通文件/符号链接逻辑边界正确（注：在无 GUI 回收站的 CI/沙箱下可用 `trash_path_impl` 验证前置安全检查与错误格式，在 macOS 本机验证真实文件移入废纸篓或通过临时文件测试并避免污染用户目录）。

### 1.2 磁盘草稿 WAL 与会话哨兵（新模块 `src-tauri/src/recovery.rs`）
- 私有存储目录：`app.path().app_data_dir()/drafts/`。
- 所有核心读写均抽出接受 `dir: &Path` 的纯函数，方便 `cargo test` 在 `tempfile::TempDir` 中完整覆盖：
  - `validate_draft_id(id: &str) -> Result<(), String>`：严格限制为 `1..=64` 个 ASCII 字母、数字、`-`、`_`，杜绝目录穿越。
  - 常量护栏：`MAX_DRAFT_BYTES: usize = 20 * 1024 * 1024`（单草稿 20 MiB 上限）、`MAX_DRAFT_FILES: usize = 100`。
  - 数据结构（`Serialize, Deserialize`）：
    - `DraftSnapshotInput` / `DraftSnapshot`：`schema_version: u32`（固定 `1`）、`draft_id: String`、`tab_id: String`、`path: Option<String>`、`name: String`、`doc: String`、`saved_doc_hash: String`、`base_mtime: u64`、`updated_at: u64`、`bytes: usize`。
    - `SessionMarker`：`session_id: String`、`pid: u32`、`started_at: u64`。
    - `RecoveryInventory`：`unclean_exit: bool`、`previous_session: Option<SessionMarker>`、`drafts: Vec<DraftSnapshot>`、`corrupt_files: Vec<String>`。
  - 命令列表：
    - `recovery_save_draft(draft: DraftSnapshotInput, app) -> Result<(), String>`：校验 `draft_id` 与大小上限，通过 `path_safety::atomic_write_bytes` 原子写入 `<dir>/<draft_id>.json`（防写到一半崩溃损坏）。
    - `recovery_delete_draft(draft_id: String, app) -> Result<(), String>`：校验 `draft_id`，删除对应 JSON，若 `NotFound` 视为成功。
    - `recovery_list_drafts(app) -> Result<RecoveryInventory, String>`：读取 `session.lock.json`（若存在则标记 `unclean_exit = true`）并扫描所有 `*.json`（排除 `session.lock.json`），按 `updated_at` 降序返回；单文件损坏时记录到 `corrupt_files` 而不影响其他合法草稿恢复。
    - `recovery_clear_all(app) -> Result<(), String>`：清理目录内所有草稿文件（不删 `session.lock.json`）。
    - `recovery_mark_session_start(session_id: String, app) -> Result<bool, String>`：检测并记录是否已有残留 `session.lock.json`（返回 `was_unclean`），随后原子写入当前 `session.lock.json`。
    - `recovery_mark_clean_exit(session_id: String, app) -> Result<(), String>`：正常退出时删除 `session.lock.json`（若 `session_id` 匹配或文件存在）。
- 单元测试：覆盖原子写入/读回、非法 `draft_id`（`../x`、空串、含 `/`）拒绝、超过 20 MiB 拒绝、异常退出检测与正常退出清理、损坏 JSON 容错隔离。

### 1.3 本地滚动诊断日志与脱敏导出（新模块 `src-tauri/src/diagnostics.rs`）
- 私有存储目录：`app.path().app_data_dir()/logs/`，主文件 `lame.log`，滚动上限 `2 MiB`，保留最多 3 个文件（`lame.log`、`lame.log.1`、`lame.log.2`）。
- 敏感信息脱敏函数 `pub(crate) fn redact_sensitive(input: &str) -> String`：
  - 替换 `Bearer <token>`、`sk-[A-Za-z0-9_-]{12,}`、`AIza[0-9A-Za-z_-]{20,}`、`api[_-]?key\s*[:=]\s*[^\s,"']+`、`Authorization:\s*[^\r\n]+` 等模式为 `[REDACTED]`。
- 全局锁 `Mutex<()>` 序列化写入与滚动，单条消息截断至 `4 KiB` 并清洗换行控制字符，写入格式：`[ISO/epoch-ms] [LEVEL] [source] message | detail`。
- 命令列表：
  - `diag_log(level: String, source: String, message: String, detail: Option<String>, app) -> Result<(), String>`
  - `diag_summary(app) -> Result<DiagSummary, String>`（返回 `log_dir`、`total_bytes`、`file_count`、`recent_entries: Vec<String>` 最近 80 条）
  - `diag_export(dest_path: String, app) -> Result<DiagExportResult, String>`：通过 `validate_path_segment` + `safe_write_target` + `atomic_write_bytes` 写出脱敏诊断报告（含应用版本、OS/arch、日志统计、最近日志全文），返回 `{ path, bytes }`。
  - `diag_clear(app) -> Result<(), String>`：清空 `lame.log*`。
- 在 `src-tauri/src/lib.rs` 中：
  - 注册 `mod recovery;` 与 `mod diagnostics;` 以及全部 11 个新命令。
  - 在 `run()` 启动早期安装 Rust `panic` hook（保留原默认 hook），将 panic 信息与位置经 `redact_sensitive` 后写入 `diagnostics` 日志（通过 `OnceLock<PathBuf>` 缓存 `log_dir`，避免 panic 时锁死或二次 panic）。
- 单元测试：覆盖日志写入、超阈值自动滚动（保留最多 3 份）、敏感密钥脱敏、报告导出原子写入与路径安全拦截。

### 1.4 前端 IPC 封装（`src/app/ipc.js`）
- 仅在 `src/app/ipc.js` 新增轻量透传方法：
  - `trashPath(path)`
  - `recoverySaveDraft(draft)`, `recoveryDeleteDraft(draftId)`, `recoveryListDrafts()`, `recoveryClearAll()`, `recoveryMarkSessionStart(sessionId)`, `recoveryMarkCleanExit(sessionId)`
  - `diagLog(level, source, message, detail = null)`, `diagSummary()`, `diagExport(destPath)`, `diagClear()`
- 在 `ERROR_KEY_BY_KIND` / `ERROR_KEY_BY_CODE` 中保留兼容结构化错误映射（如需映射 `TrashUnavailable` 则同步加好双语 key 或在阶段二补齐）。

---

## 阶段二（`safety-02`）：前端防丢闭环 UI、宿主接入与端到端测试

### 2.1 文件树安全删除进回收站（`src/app/tree.js`）
- `deleteEntry(entry)` 改为：
  - 确认弹窗使用双语回收站文案（macOS 显示「移至废纸篓 / Move to Trash」，Windows/Linux 显示「移至回收站 / Move to Recycle Bin」）。
  - 调用 `ipc.trashPath(entry.path)`；成功后提示 `tree.trashedToast` 并沿用原有 `pruneExpandedPrefix` / `onWorkspaceChanged({ removed })`。
  - 若 `trashPath` 失败（如跨卷/无回收站支持），弹出二次显式确认弹窗（`tree.trashFallbackConfirm`），**仅在用户明确同意后**才调用 `ipc.removePath(entry.path)` 永久删除；否则中止并保留原文件。

### 2.2 磁盘草稿 WAL 协调器与崩溃恢复弹窗
- **`src/app/safety/draft-recovery.js`**（纯逻辑协调器，支持依赖注入以便 Node 单元测试）：
  - `createDraftRecovery({ ipc, getTabs, onRestoreDraft, onToast, debounceMs = 800 })`
  - 为每个 tab 生成稳定安全的 `draftId`（如 `tab_${tab.id}` 清洗为 `[a-zA-Z0-9_-]{1,64}`）。
  - `scheduleSnapshot(tab)`：仅当 `tab.dirty || (!tab.path && tab.doc.length > 0)` 时按 `debounceMs` 防抖写入 `recoverySaveDraft`（保存 `draftId`, `tabId`, `path`, `name`, `doc`, `savedDocHash`, `baseMtime`, `updatedAt`）；若 tab 变干净则立即 `clearDraft(tab)`。
  - `flushAll(tabs)`：退出前立刻把待写防抖任务落盘或清理干净 tab 的草稿。
  - `bootCheck()`：在 `boot()` 启动时：
    1. 先调用 `recoveryListDrafts()` 读取上次是否 `uncleanExit` 与全部草稿；
    2. 再调用 `recoveryMarkSessionStart(sessionId)` 写入本次会话锁（顺序不可反，避免覆盖旧锁！）；
    3. 过滤出真正需要恢复的草稿（对比当前已打开标签与磁盘文件：若磁盘文件内容已与草稿完全一致则自动清理冗余草稿；若因崩溃或 `localStorage` 配额截断导致草稿未恢复或比磁盘更新，则纳入 `pendingDrafts`）。
  - `markCleanExit()`：正常退出完成未保存确认后调用 `recoveryMarkCleanExit(sessionId)`。
- **`src/app/safety/recovery-modal.js`**：
  - 挂载在 `#recovery-modal`（`role="dialog"`, `aria-modal="true"`），支持 Esc 关闭与焦点管理。
  - 左侧/上方列出可恢复草稿（复选框默认全选、文档名、路径或「未命名」、更新时间、字符/行数、状态标签「与磁盘存在差异 / 未命名草稿 / 原文件已移除」）。
  - 右侧/下方实时预览选中草稿：
    - 若草稿关联的 `path` 在磁盘仍存在，调用 `buildDiffView(diskContent, draft.doc, { readOnly: true })` 展示磁盘与草稿差异；
    - 否则展示可读文本预览。
  - 底部按钮：**恢复所选（主按钮）**、**丢弃所选（危险按钮）**、**稍后处理（幽灵按钮）**。
  - 恢复动作：若对应路径已在标签中打开则更新该标签内容并保持 `dirty = true`（`savedDoc = diskContent`）；否则新建/打开标签承载恢复内容（`dirty = true`）；恢复完成后清理该草稿快照。

### 2.3 外部变更四向冲突 Diff 弹窗与顶部冲突横幅
- **`src/app/safety/conflict-modal.js`**：
  - 管理每标签的冲突状态 `tab.conflict = { kind: 'modified' | 'deleted', diskMtime, diskContent, detectedAt }`。
  - 提供两层交互：
    1. **非阻塞顶部横幅 `#conflict-banner`**（位于 `#editor-pane` 顶部）：当当前活动标签存在未解决冲突时展示，包含一句话说明与「查看差异并解决 / Resolve」按钮，切换标签时自动同步显隐。
    2. **四向冲突解决弹窗 `#conflict-modal`**（复用 `buildDiffView(tab.doc, diskContent, { readOnly: true })`，头部明确标注「本地未保存版本」与「磁盘最新版本」及行统计）：
       - **外部修改（`kind === 'modified'`）四向动作**：
         1. **重新加载磁盘（Reload from Disk）**：在替换前若开启了编辑历史（`prefs.historyEnabled`）先尽力写入一次历史快照（不阻断），然后用 `diskContent` 更新 `tab.doc` / `tab.savedDoc` / `tab.mtime`、`dirty = false`，清理草稿 WAL 与冲突状态。
         2. **保留本地并覆盖磁盘（Keep Local & Save）**：更新 `tab.mtime = diskMtime` 后立即调用 `saveTab(tab)` 落盘并清除冲突状态。
         3. **另存为副本（Save Local As…）**：调用 `saveTab(tab, { as: true })`，保住本地与磁盘两份内容。
         4. **稍后处理（Dismiss）**：关闭弹窗，保留 `#conflict-banner` 供用户随时重新打开解决，不自动覆盖磁盘。
       - **外部删除（`kind === 'deleted'`）三向动作**：
         1. **恢复写回原路径（Recreate File）**：将 `tab.doc` 写回原 `tab.path` 并刷新 `mtime` 与文件树。
         2. **另存为…（Save As…）**：调用 `saveTab(tab, { as: true })`。
         3. **关闭标签（Close Tab）**：放弃内容并关闭标签。
         （点击关闭/Esc 时保留横幅，不丢内容。）
- **`src/app/main/tabs-io.js` 集成**：
  - `checkExternalChanges()`：
    - 当 `fileMeta(path)` 返回 `null` 时：标记 `kind: 'deleted'` 冲突（不再静默忽略！），若为当前活动标签且首次发现则拉起冲突提示/横幅。
    - 当 `meta.mtime !== tab.mtime` 且 `tab.dirty` 时：读取磁盘内容 `diskContent`；若 `diskContent === tab.doc`（外部改成了相同内容）则静默同步 `savedDoc`、`mtime`、`dirty = false` 并清草稿；若不同则记录 `kind: 'modified'` 冲突，当前活动标签首次命中该 `mtime` 时自动打开 `#conflict-modal`，后台标签显示带「解决冲突」动作按钮的 toast 并挂接横幅。
  - `autoSaveTab()`：若发现 `!meta || meta.mtime !== tab.mtime`，不再只弹 `auto.stale` 报错，而是调用 `checkExternalChanges()` 触发可视化冲突解决并暂停该陈旧 mtime 的自动保存。
  - 当用户手动 `saveTab` 成功或通过冲突弹窗解决后，清除 `tab.conflict` 并刷新横幅。

### 2.4 前端诊断捕获、设置页入口与命令面板
- **`src/app/safety/diagnostics.js`**：
  - `installDiagnostics({ ipc })`：挂载 `window.addEventListener('error', ...)` 与 `window.addEventListener('unhandledrejection', ...)`，内置敏感字段脱敏与滑动窗口限流（每分钟最多 30 条，避免错误风暴），转发到 `ipc.diagLog`（传输失败仅 `console.warn`，绝不递归抛错）。
  - 提供 `exportDiagnosticsReport({ ipc, ui, tr })` 通用导出流程：`pickExportPath('lame-diagnostics.txt', ...)` → `ipc.diagExport(dest)` → 成功 toast（含打开目录动作）。
- **`src/app/settings.js`**：
  - 在设置页新增「数据安全与诊断」区块（放在 `editor` 底部或独立 `safety` / `about` 区域，保持侧边导航清晰对称）：
    - **崩溃恢复草稿**：实时显示当前磁盘可恢复草稿数量 + 「查看恢复草稿」按钮。
    - **本地诊断日志**：显示当前日志占用体积与文件数 + 「导出诊断报告…」「打开日志目录」「清空日志」三个按钮。
- **`src/app/main/menus-shortcuts.js`**：
  - 命令面板新增：`safety.recovery`（查看可恢复草稿）与 `safety.exportDiag`（导出诊断报告）。
- **样式与双语**：
  - 新建 `src/styles/06-safety.css` 并在 `src/styles/index.css` 引入，完全使用主题 CSS 变量，确保深/浅色与自定义主题一致可读。
  - `src/app/locales/zh.js` 与 `src/app/locales/en.js` 新增对称 `safety.*` 与 `tree.trash*` 键（100% 键名与占位符对齐）。

### 2.5 自动化测试与验证门禁
- **`tests/safety.test.mjs`**（加入 `package.json` `npm test`）：
  - 测试 `draft-recovery`：防抖写入、保存后自动清理、启动检测 `uncleanExit`、与磁盘一致草稿自动去重、恢复与丢弃流程。
  - 测试 `conflict-modal` / `tabs-io` 外部变更与删除状态机：脏文件外部修改（四向动作）、内容相同时静默同步、外部删除（写回/另存为/关闭）、`autoSaveTab` 遇陈旧 mtime 转冲突解决而非静默覆盖。
  - 测试 `diagnostics`：密钥脱敏、限流防风暴、异常捕获不递归。
  - 测试 `tree` 删除进回收站及失败后二次确认永久删除分支（取消时不调用 `removePath`，确认后才调用）。
- **`tests/safety-browser.mjs`**（Headless Chrome Playwright E2E）：
  - E2E 覆盖：
    1. 崩溃恢复弹窗：模拟 `uncleanExit: true` + 2 份草稿（1 份磁盘差异、1 份未命名），验证弹窗自动弹出、Diff 预览渲染、勾选恢复后标签变为 dirty 且内容一致、草稿被清理；
    2. 外部变更四向冲突：模拟活动脏标签被外部修改，验证 `#conflict-modal` 与 `buildDiffView` 渲染，验证「稍后处理」弹出 `#conflict-banner`、重新点击横幅打开弹窗、验证「重新加载磁盘」与「保留本地并保存」与「另存为」路径；
    3. 外部删除冲突：模拟活动标签磁盘文件被删除，验证「恢复写回原路径」；
    4. 设置页「数据安全与诊断」区块渲染、导出诊断报告触发与中英语言切换无漏键。

---

## 阶段三：Architect 审计与自动发布打包

- 严格运行 `python3 .agent-bridge/bridge.py audit --strict` 与全量测试（`cargo test` + 全部 Node 测试 + 全部关键 Browser E2E）。
- 按项目级规则 [AGENTS.md](../AGENTS.md) 执行 `npm run build` 生成 Release `.app` / `.dmg`，运行 `codesign --verify --deep --strict --verbose=2` 与 `hdiutil verify` 验收，并更新日志。
