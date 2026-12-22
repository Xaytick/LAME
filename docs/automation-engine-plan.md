# LAME AI 自动化工作流引擎设计方案与分阶段实施计划（评审修订定稿）

> 状态：**APPROVED_WITH_REVISIONS → 已合入全部评审条款（2026-12-19）**
> 评审依据：`.agent-bridge/tasks/auto-plan-review.notes.md`

## 1. 产品目标与核心原则

将轻量级、本地优先的**自动化工作流引擎**深度接入 LAME 右侧 **Agent 面板**，做到：
- **零门槛上手**：内置开箱即用的 4 套高频预设、简明帮助说明与 4 条可点击的自然语言示例；普通用户在 Agent 对话里说大白话即可生成可读流程卡片，先试跑、再一键启用。
- **可视化可控**：提供极简积木式可视化微调界面（触发时机 → 条件筛选 → 动作堆叠），无需写脚本或懂正则表达式/JSON。
- **默认安全与严格边界**：仅允许内置 6 类安全动作白名单（零任意 Shell 执行）；Rust 侧强制工作区根目录边界与符号链接防穿越、同卷排他移动与临时落盘排他导出；绑定文档身份串行提交；写前强制留存编辑历史；模型提案与 `EDIT` 补丁严格互斥。
- **轻量复用现有基建**：复用 `skills.js`、`tabs-io.js`、`exporters.js`、`knowledgeService`、`patch-review.js`、`history.rs` 与 `ipc.js`，不引入重型前端依赖。

---

## 2. 数据模型与硬性安全约束（含评审 P0/P1 条款）

### 2.1 规则 Schema（`AutomationRule` v1）

- `id`（本地生成，模型提案无权指定）、`version: 1`、`name`、`description`、`enabled`（模型提案默认 `false`，用户点击确认后才启用）、`presetId`
- `trigger`: `{ type: 'manual' | 'on_save', includeAutoSave: false }`
  - `on_save` 仅响应显式保存 / 另存成功后的新路径（关闭、批量关闭、退出触发的保存默认跳过；取消/失败不发；`includeAutoSave` 默认 `false`）。
- `conditions`: `{ pathGlob: string, frontmatter: [{ key, op: 'equals' | 'contains' | 'exists' | 'not_exists', value }] }`
  - `pathGlob` 必须支持零层目录匹配（如 `weekly/**/*.md` 匹配 `weekly/a.md` 与 `weekly/2026/a.md`）。
- `actions`（严格白名单，按固定校验与执行计划编排）：
  1. `update_frontmatter`: `{ set, addTags }`（支持 `{{today}}` / `{{datetime}}` / `{{filename}}`）
  2. `ai_frontmatter`: `{ fields: ['summary' | 'tags'], overwrite: false }`
  3. `ai_transform`: `{ skillId, instruction, applyMode: 'review' | 'direct' }`
  4. `move_file`: `{ targetDir, createDir: true }`
  5. `export_doc`: `{ format: 'html', outputDir }`
  6. `sync_knowledge`: `{}`
- `confirmBeforeRun: true`（写/移动/AI 动作默认安全确认）

### 2.2 评审合入的 6 项 P0/P1 硬性约束

1. **受限 Rust 工作区排他文件操作 + 路径穿越修复（P0）**：
   - 修复 `src/app/editor/path-wrap-utils.js` 中 `isSameOrChildPath('/ws/../outside', '/ws')` 误判为真的路径规约缺陷（先按分段消解 `.` / `..` 再判断父子边界）。
   - 在 `src-tauri/src/fs_ops.rs` & `path_safety.rs` 新增受工作区根目录约束的排他操作命令（如 `move_file_in_root` / `write_file_exclusive_in_root`），逐级解析真实父目录并校验 symlink 不越界；同卷排他改名（跨卷明确报错）；导出先在同目录写临时文件再排他发布，失败清理临时文件。无工作区时禁止 `move_file`，`export_doc` 仅允许已保存文档同级目录。
   - `src-tauri/src/history.rs` 的 `history_rename` 在迁移锁内拒绝目标 ref 冲突，防止静默覆写历史。
2. **绑定文档身份的串行提交队列与写前历史前置条件（P0）**：
   - 每次自动化执行绑定 `{ workspaceKey, workspaceSeq, tabId, path, revision, mtime, origin, runId, snapshot }`。
   - 手动保存、自动保存、外部重载、移动与自动化写回共用每文档串行提交队列；AI 等待与确认弹窗在队列外执行，真正落盘前复核标签、工作区、路径、编辑版本与磁盘快照（任何变化均安全中止，绝不覆盖用户在途输入）。
   - 直接写回正文/元数据前，必须对绑定旧键 `await ipc.historyRecord` 留存原文版本；历史功能禁用或记录失败时禁止直写（需明确提示/拒绝）。
   - 移动打开文档时原位更新路径与名称，保留 CM6 状态、选区与撤销栈，按顺序同步 `historyRename`、文件树、面包屑、最近文件与新旧路径知识库索引；文件已移而历史失败时保留新路径并上报部分完成。
3. **统一共享执行计划与真试跑（P0）**：
   - `runner.js` 在执行前先完整校验整条动作链（含校验 `skillId` 存在及模板变量完整），按虚拟正文与虚拟路径顺序规划，将所有正文/Frontmatter 变更合并为一次审核/提交，再依次执行移动、导出与知识库同步。
   - `dryRun: true` 严格零副作用（不写文件、不建目录、不改编辑器、不动历史与索引），若包含 AI 调用则明确标注。
   - 对非流式 `ipc.aiChat` 提供超时门控，超时后丢弃迟到返回。
   - 来源标记随事务、自动保存与改名传递，叠加路径抑制与冷却防抖，彻底杜绝规则互触发与死循环。
4. **三视图纯本地静默 HTML 导出（P0）**：
   - 无论源码/分屏/预览模式，自动导出统一传 `previewEl: null` + `markdown: snapshot` + `docPath: boundPath` 走离屏渲染，绝不复用可能陈旧的 `#preview` DOM。
   - 默认拒绝远程 URL 图片与越界本地路径（仅内联允许根目录内的本地资源），明确报告资源/渲染错误；导出 CSS 剥离 `--ed-bg-image` 等宿主编辑背景变量。
5. **模型提案与 `EDIT` 补丁严格互斥（P0）**：
   - 仅依据本轮用户意图或点击帮助示例按需注入自动化协议提示词（限量脱敏目录与技能摘要并计入 `context-builder.js` 预算）。
   - 流式期间不渲染可执行提案；仅在回复成功且未取消/未截断后、引用改写前对原始回复做一次排他分类：仅接受单个闭合顶层 ```` ```lame-automation ```` 块并严格校验 JSON；混合 `EDIT` 与提案、多块、非法或未闭合块均明确报错并同时禁用补丁与规则启用入口。
   - 卡片纯文本节点渲染防 XSS；确认启用时按 `(workspace, sessionId, messageId, proposalHash)` 幂等去重，以持久化存储结果为准（绝不吞存储失败）。
   - 从 `patch-review.js` 抽出绑定文档身份的异步 Diff 审核接口，确认时复核文档身份，防止同名/同文串页。
6. **类型与区间保真的 Frontmatter 解析写入（P1）**：
   - `src/app/automation/frontmatter-ops.js` 独立于展示用的 `src/renderer/frontmatter.js`，仅共享分隔符与键名约定；保留顶层标量与 `tags` 数组的真实类型与源码偏移区间，区间替换/去重追加/幂等执行，保留未动字段、注释、正文、BOM、换行符与末尾空行；未闭合/超限/重复键/不安全类型直接报错。

---

## 3. 分阶段实施与验证门禁

### 阶段一（`auto-01`）：Rust 安全文件原语 + 自动化内核（纯逻辑、Frontmatter、存储、执行器）
- 修复 `isSameOrChildPath` 路径规约，补齐 `src-tauri/src/fs_ops.rs`、`path_safety.rs`、`history.rs`、`lib.rs`、`src/app/ipc.js` 的工作区排他移动/导出与历史冲突保护，并补全 Rust 单测（含 symlink 越界、并发抢占、重名、跨卷/失败清理）。
- 实现 `src/app/automation/` 模块群：`schema.js`、`frontmatter-ops.js`、`presets.js`、`store.js`、`runner.js`（均 < 500 行）。
- 新增 `tests/automation.test.mjs`，跑通 `cargo test` + `npm run assets` + 全套 Node 测试（`automation` / `editor` / `kb-ux` / `agent`）。

### 阶段二（`auto-02`）：Agent 面板自动化抽屉、内置帮助与示例、零代码编辑器、三视图静默导出与宿主保存/移动接线
- 实现 `src/app/chat/automations-ui.js`（内置可折叠快速帮助 + 4 条可点击自然语言示例 + 4 套预设 + 我的规则 + 最近 30 条脱敏运行日志）、`src/app/chat/automation-editor.js`、`src/styles/07-automations.css`。
- 在 `src/index.html`（`.chat-head-actions`）加入 `#chat-automations`，接入 `tabs-io.js` / `panels-bridge.js` 的显式保存触发、每文档串行提交队列、原位移动打开标签、写前强制 `historyRecord` 及纯本地三视图离屏 HTML 导出（剥离 `--ed-bg-image`）。
- 补全 `zh.js`/`en.js` 双语键值与真实无头 Chrome 交互测试。

### 阶段三（`auto-03`）：对话式自然语言编排（`lame-automation` 互斥提案卡 + 试跑/微调/幂等启用）+ 全量验收 + 桌面端打包签名
- 在 `context-builder.js`、`send-pipeline.js`、`render.js`、`patch-review.js` 落地按需协议注入、互斥分类、可读流程卡片（试跑/微调/保存并启用）与绑定文档的异步 Diff 审核。
- 补全分片/取消/截断/混合协议/重绘重启去重的 Node + 无头 Chrome 端到端验收。
- 严格静态审计零告警后，按 `AGENTS.md` 执行 `npm run build` 打包 macOS `.app` / `.dmg` 并通过 `codesign --verify --deep --strict --verbose=2` 校验。
