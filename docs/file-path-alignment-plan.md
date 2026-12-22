# LAME 文件与路径管理优化及 Agent / 知识库对齐方案

> 状态：已规划，准备分两阶段交由 Codex 执行（`paths-01` 统一路径模型 + Rust 知识库来源迁移 + 共享动作与单测 → `paths-02` 文件树/面包屑/标签/Agent/知识库全链路接入与端到端测试）。

## 核心问题诊断

1. **路径逻辑与展示坐标系分裂**：`tree.js`、`knowledge-path.js`、`path-wrap-utils.js`、`main.js`、`quickopen.js`、`knowledge-panel.js` 各自维护路径规范化与格式化逻辑；知识库与引用默认使用工作区相对路径 `displayPath`，而文件树、面包屑、标签页只能复制绝对路径，缺乏相对路径与 Markdown 链接复制。
2. **文件管理与 Agent / 知识库之间缺少直达通路**：文件树、面包屑与标签右键菜单无法一键「添加到 Agent 附件」或「加入知识库…」；文件树看不出哪些目录/文件已被知识库收录；面包屑父目录段仅为静态 `<span>`，无法点击导航；深层目录移动只能靠鼠标拖拽，缺乏「移动到…」选择器。
3. **Agent `@` 引用与附件路径脱节**：`composer.js` 的 `handleAtMention` 仅调用 `ipc.listDir(ws)` 读取工作区根目录第一层且未按输入内容过滤，子目录文件完全不可见；附件卡片与发给 LLM 的上下文仅展示裸文件名 `a.name`，同名文件（如多个 `README.md`）无法区分，且点击附件不能打开原文件。
4. **重命名 / 移动未与 Agent 及知识库闭环**：`automation-host.js` 的 `relocate()` 会迁移标签页、历史与草稿，但 Agent 待发附件仍持有失效旧路径，知识库显式 `file`/`dir` 来源仍指向旧路径（导致来源失效），且知识库面板来源行无法一键回到文件树定位或直接添加当前活动文档。

---

## 阶段一（`paths-01`）：统一路径核心、Rust 知识库来源迁移与共享路径动作

### 1.1 统一路径纯函数模块（`src/app/paths.js`）
- 新建零副作用、跨平台纯函数模块 `src/app/paths.js`（同时可在 Node 单元测试与浏览器环境直接运行）：
  - `isCaseInsensitivePlatform(os)`: `macos` / `windows` 返回 `true`，`linux` 返回 `false`（未传入时回退检测 `document.documentElement?.dataset?.os` 或 `process.platform`）。
  - `normalizePath(value, { caseInsensitive = false } = {})`: 统一分隔符为 `/`、剥离 Windows `\\?\` / `\\.\` 前缀、去除末尾多余 `/`（保留 `/` 与 `C:/`）、解析 `.` 与 `..` 词法段（不丢根前缀）；仅在 `caseInsensitive: true` 时小写。
  - `basename(value)` / `dirname(value)` / `joinPath(parent, child)` / `sepFor(value)`。
  - `samePath(a, b, opts)` / `isSameOrChildPath(child, parent, opts)`: 严格按路径段边界判断（避免 `/docs` 误匹配 `/docs-old`）。
  - `relativeToWorkspace(fullPath, workspace, opts)`: 若 `fullPath` 位于 `workspace` 内，返回规范 POSIX 风格相对路径（如 `docs/architecture.md`；等于根目录返回 `''`）；若在工作区外返回 `null`。
  - `shortenHomePath(fullPath)`: 将 `/Users/<name>`、`/home/<name>`、`C:/Users/<name>` 缩略为 `~`。
  - `formatDisplayPath(fullPath, workspace, opts)`: 全应用统一展示结构：
    - `{ full, name, dir, display, relative, inWorkspace }`
    - 工作区内：`display = relative || name`，`dir = dirname(relative)`（根目录文件为空串），`inWorkspace = true`；
    - 工作区外：`display = shortenHomePath(full)`，`dir = dirname(display)`，`inWorkspace = false`。
  - `formatMarkdownLink(targetPath, fromDocPath, workspace, { label } = {})`: 基于 `fromDocPath` 所在目录计算最短相对路径（若未保存文档则退回相对工作区路径，再退回文件名），对空格与括号做 URL 编码，输出 `[label](encodedPath)`。
  - `rebasePathPrefix(targetPath, oldPrefix, newPrefix, opts)`: 文件或父目录重命名/移动后安全迁移路径（精确匹配直接替换，子路径替换前缀并保留原分隔符风格，无关路径返回 `null`）。
- 兼容收敛：
  - `src/app/knowledge-path.js` 复用 `src/app/paths.js`，保持 `scopeMatchesPath` 与 `scopeRootWithin` 签名与行为不变（同时修复 Linux 大小写敏感与前缀边界）。
  - `src/app/editor/path-wrap-utils.js` 保持所有既有导出签名不变，可按需复用或与 `paths.js` 语义保持一致。

### 1.2 Rust 后端知识库来源原子迁移（`src-tauri/src/knowledge/`）
- 在 `src-tauri/src/knowledge/commands.rs` 新增可测试核心函数 `relocate_scopes_in_dir(root: &Path, from_path: &str, to_path: &str) -> Result<Vec<String>, String>` 与 Tauri 命令：
  ```rust
  #[tauri::command]
  pub fn knowledge_relocate_scopes(
      app: tauri::AppHandle,
      state: tauri::State<'_, KnowledgeState>,
      from_path: String,
      to_path: String,
  ) -> Result<Vec<String>, String>
  ```
- 行为要求：
  - 持有 `state.manifest_lock`，读取 `manifest.json`。
  - 对每个知识库的每个 `SourceScope`：判断其 `root_path` 或 `canonical_root` 是否等于 `from_path` 或位于 `from_path` 目录之下（严格路径组件边界匹配，macOS/Windows 大小写不敏感、Linux 大小写敏感）。
  - 对命中的 `scope`，按新前缀算出目标路径 `next_path`，调用 `build_scope(&ScopeInput { kind: Some(scope.kind.clone()), path: next_path })` 生成合法的新 `SourceScope`（保留符号链接拒绝与真实存在性检查；若新路径暂不存在则不破坏其他来源，记录错误或跳过不影响无关库；若同库内已存在相同 `(kind, canonical_root)` 则去重）。
  - 仅在有变更时原子保存 `manifest.json`，清理 `state.index_cache` 中受影响库并调用 `invalidate_query_cache(&state)`，返回发生变更的 `base_id` 列表。
- 在 `src-tauri/src/knowledge/mod.rs`、`src-tauri/src/lib.rs` 注册 `knowledge_relocate_scopes`；在 `src/app/ipc.js` 暴露 `knowledgeRelocateScopes(fromPath, toPath)`；在 `src/app/knowledge-service.js` 新增：
  - `relocateScopes(fromPath, toPath)`: 调用 `ipc.knowledgeRelocateScopes`，刷新列表并对受影响知识库以及 `fromPath`/`toPath` 命中库触发静默对账同步。
  - `getCoverageForPath(targetPath)`: 纯同步查询（基于内存中已加载的 `bases`），返回覆盖该路径的知识库摘要数组 `[{ id, name, kind, usageStatus, exact }]`（供文件树微标与右键菜单实时展示，零额外 IPC 开销）。
- 在 `src-tauri/src/knowledge/tests.rs` 新增 Rust 单元测试：覆盖单文件来源移动、父目录重命名带动子目录/子文件来源迁移、重复来源去重、无关来源不被改动、以及前缀边界（`/docs` 不误伤 `/docs-backup`）。

### 1.3 跨入口统一路径动作模块（`src/app/path-actions.js`）
- 新建 `src/app/path-actions.js`，导出 `createPathActions(ctx)`，统一服务文件树、面包屑、标签页右键菜单与命令面板：
  - `copyRelativePath(path)`：优先复制工作区相对路径，若在工作区外提示并回退绝对路径或禁用提示。
  - `copyAbsolutePath(path)`：复制绝对路径。
  - `copyMarkdownLink(path)`：基于当前活动文档计算相对 Markdown 链接并复制。
  - `attachToAgent(path)`：确保 Agent 面板打开并调用 `refs.chat.addPaths([path])`，给出清晰 toast 反馈。
  - `buildAddToKbItems(path, isDir)`：生成可直接塞入 `showMenu` / `showContextMenu` 的子项列表：
    - 显示「加入知识库」分组标题；
    - 列出已有知识库（若该路径已被此库覆盖则 `checked: true` 且展示已收录状态，点击未收录库直接 `addSources` + `sync`）；
    - 末尾提供「新建知识库并收录…」，直接以文件名/目录名为默认名创建并同步。
  - `openMoveDialog(entry)`：打开轻量键盘友好目录选择器（模态或列表选择），列出工作区根目录与所有合法子目录（自动排除自身、自身子目录与当前所在父目录），支持输入过滤、回车确认并调用 `ctx.automation.relocateTree(entry, target, 'move')`（确保标签、历史、草稿、Agent 附件、知识库全链路同步！）。
- 新增 `tests/paths.test.mjs`（并加入 `package.json` `test` 脚本）：覆盖 `paths.js` 全部分支、`knowledge-path.js` 边界、`path-actions.js` 行为及 `knowledgeService.getCoverageForPath` / `relocateScopes`。

---

## 阶段二（`paths-02`）：文件树、交互式面包屑、Agent `@` 引用/附件与知识库面板全面对齐

### 2.1 文件树升级（`src/app/tree.js`）
- 右键菜单（文件/目录）接入 `pathActions`：
  - 新增 `移动到…`（调用 `pathActions.openMoveDialog(entry)`）；
  - 新增 AI & 知识库区块：`添加到 Agent 附件`（文件）、`加入知识库…`（文件与目录，含子菜单或展开项）；
  - 路径区块升级：`复制相对路径`（工作区内显示）、`复制绝对路径`、`复制为 Markdown 链接`（文件）、`在访达/资源管理器中显示`。
- 根目录右键菜单新增 `将当前工作区加入知识库…` 与 `复制工作区路径`。
- **知识库覆盖微标**：当传入 `getKnowledgeCoverage(path)` 时，对已被启用知识库收录的文件/目录在行尾渲染轻量 `.tree-kb-dot`（不挤占文件名宽度，`title` 标明所属知识库名称）；监听 `knowledgeService.subscribe(...)` 在知识库来源增删/迁移后自动刷新微标状态。
- 过滤结果项也复用 `formatDisplayPath` 展示干净的工作区相对父目录。

### 2.2 可点击交互式面包屑与标签页菜单（`src/app/main/outline-sync.js`, `src/app/main/menus-shortcuts.js`）
- `#doc-breadcrumb`：
  - 工作区内的每一级父目录段改为 `<button type="button" class="bc-seg is-dir">`：
    - 左键点击：读取该目录 `ipc.listDir(dirPath, { showHidden })`，弹出同级条目菜单（目录排前、文件排后，当前路径下高亮 `✓`；点击文件直接打开，点击目录在文件树定位展开）；
    - 右键点击：弹出目录快捷菜单（在侧栏定位、复制相对路径、复制绝对路径、加入知识库…、在访达中显示）。
  - 工作区外打开的文件在面包屑最左端展示轻量 `.bc-ext-badge`（「外部 / External」），悬浮显示完整路径，点击可快捷「在访达中显示 / 加入知识库 / 打开所在文件夹为工作区」。
  - 文件段左键点击默认复制**工作区相对路径**（工作区外复制绝对路径），右键菜单接入完整 `pathActions`（复制相对路径、复制绝对路径、复制为 Markdown 链接、添加到 Agent 附件、加入知识库…、在侧栏定位、在访达中显示）。
- 标签页右键菜单（`tabMenu`）与命令面板（`getCommands`）补齐：`复制相对路径`、`复制为 Markdown 链接`、`移动到…`、`添加到 Agent 附件`、`加入知识库…`。

### 2.3 Agent 递归 `@` 引用、相对路径附件与重命名联动（`composer.js`, `attachments.js`, `chat.js`, `context-builder.js`）
- **注意保护用户既有未提交改动**：严禁破坏 `attachments.js` / `stream-utils.js` / `context-builder.js` / `token-budget.js` 中现有的无截断 token 预算策略！
- **`src/app/chat/composer.js`（`@` 引用全面升级）**：
  - 接收 `getWorkspaceFiles`（优先复用 `quickopen` 递归索引，回退 `ipc.searchFiles(ws, null, 5000)`）与 `getKnowledgeCoverage`。
  - 输入 `@<query>` 时实时按工作区相对路径 + 文件名模糊筛选（过滤文本/Markdown/代码/常见图片，按文件名精确前缀 > 相对路径子串 > 模糊匹配排序，取前 12 条），展示「文件名 + 相对父目录 + `KB` 标记（若已入库）」。
  - 支持输入框内 `ArrowDown` / `ArrowUp` / `Enter` / `Escape` 键盘选择（避免与菜单焦点冲突）。
  - 选中后将 `@<relativePath> ` 插入光标处，并将 `{ path, displayPath }` 加入附件列表。
- **`src/app/chat/attachments.js` & `src/app/chat.js`**：
  - 接收 `getWorkspace` 与 `onOpenPath`。
  - 每个附件通过 `formatDisplayPath(path, getWorkspace())` 计算 `displayPath` 与 `dir`：
    - 卡片内显示文件名；当位于子目录或有同名附件时显示紧凑的相对目录副标（`title` 为完整 `displayPath` + 绝对路径）；
    - 点击附件文件名直接调用 `onOpenPath(a.path)` 在编辑器打开查看；
  - 新增 `relocatePaths(from, to)` 方法并从 `createChat` 暴露：当文件或父目录重命名/移动后，使用 `rebasePathPrefix` 自动更新所有匹配附件的 `path`、`name`、`displayPath`、`preview` 并重绘。
- **`src/app/context-builder.js`**：
  - `formatAttachmentsSection` 优先使用 `a.displayPath || a.name` 标识文件附件与图片路径，使 Agent 看到的附件路径、当前文档路径与知识库 `hit.displayPath` 处于同一工作区相对路径坐标系（如 `docs/architecture.md`）。

### 2.4 知识库面板路径友好化与双向联动（`knowledge-panel.js`, `automation-host.js`, `panels-bridge.js`）
- **`src/app/knowledge-panel.js`**：
  - `formatScopePath(rootPath, workspace)` 升级：当来源位于当前工作区内时优先返回工作区相对展示（等于工作区根时标注当前工作区），工作区外返回 `~/` 缩略路径，保持旧调用 `formatScopePath(rootPath)` 100% 兼容。
  - 每个 `.kb-scope-row` 支持点击/右键快捷操作：
    - 单文件来源点击打开编辑；
    - 工作区内来源提供「在文件树定位」按钮/菜单项；
    - 全部来源提供「在访达中显示」「复制路径」「移除来源」。
  - `+ 添加` 来源菜单新增「添加当前文档」（当活动标签已有落盘路径时可用，一键加入并同步）。
- **`src/app/main/automation-host.js`**：
  - 在 `relocate(from, to, ...)` 完成后，除了更新打开标签、历史、草稿与最近文件外，自动执行：
    1. `refs.chat?.relocatePaths?.(from, to)` 更新 Agent 附件路径；
    2. `await refs.knowledgeService?.relocateScopes?.(from, to)` 迁移知识库显式来源并触发对账同步（取代仅靠旧路径 `syncAffectedPath` 导致显式来源失联）。

### 2.5 样式、双语与全量端到端验收
- 样式更新保持使用主题 CSS 变量（兼容浅色/深色与自定义主题），确保文件树 `.tree-kb-dot`、面包屑可点击目录按钮与 `.bc-ext-badge`、目录移动选择器弹窗、附件相对路径副标在 248px 窄侧栏下不挤压不溢出。
- `src/app/locales/zh.js` 与 `src/app/locales/en.js` 100% 键名与占位符对称。
- 新增 `tests/paths-browser.mjs`（Headless Chrome Playwright E2E）：
  1. 文件树右键菜单：复制相对路径、复制到 Markdown 链接、「移动到…」弹窗跨目录移动、以及移动后打开标签 + Agent 附件 + 知识库来源全部联动更新；
  2. 文件树 `.tree-kb-dot` 知识库覆盖微标与右键「加入知识库…」；
  3. 面包屑父目录段点击弹出同级菜单并切换文档、工作区外文件展示 `外部` 徽章；
  4. Agent 输入 `@sub` 递归过滤子目录文件、键盘回车选中插入相对路径并挂入附件、点击附件打开对应文件；
  5. 知识库面板工作区相对路径展示、来源行「在文件树定位」与「添加当前文档」，以及中英语言切换无漏键。

---

## 阶段三：Architect 审计与 Release 签名打包

- 严格运行 `bridge.py audit --strict` 与 `git diff --check`。
- 独立复验 `cargo test` + 全部 Node 测试 + `tests/paths-browser.mjs` 及关键既有浏览器回归。
- 按 [AGENTS.md](../AGENTS.md) 执行 `npm run build` 生成 Release `.app` / `.dmg`，运行 `codesign --verify --deep --strict --verbose=2` 与 `hdiutil verify` 并交付汇报。
