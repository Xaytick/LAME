# FeatherMark 知识库管理与可视化设计

| 项 | 内容 |
|---|---|
| 版本 | v0.1 |
| 日期 | 2026-12-02 |
| 代码基线 | `6bcae04` 之后的工作区实现 |
| 定位 | Markdown 编辑器内的知识引用模块，不是完整个人知识库软件 |
| 本轮交付 | 知识库内容清单 API + 三栏内容浏览器 |

---

## 1. 参考模式

| 成熟产品 | 可借鉴模式 | FeatherMark 的取舍 |
|---|---|---|
| Obsidian | File Explorer 浏览文件；Outline 展示标题；Backlinks/Outgoing Links 展示引用；Search 展示上下文与命中解释 | 借鉴“文件树 + 标题树 + 预览”，暂不做完整反链和图视图 |
| Notion | 同一数据源切换 Table/List/Board；Filter、Sort、Group、Search | 借鉴“搜索 + 新鲜度筛选 + 状态分组”，只做列表，不做多数据库 |
| NotebookLM | Sources 面板展示来源状态；引用可点击回原文；可选择来源参与回答 | 借鉴“来源清单 + 状态 + 引用回链”，保持本地只读与权限边界 |
| Logseq / Roam | Block/Page 的 linked references 与查询视图 | 当前片段已有稳定 `note_id`，未来可做轻量反链，本期不做 |

参考来源：

- Obsidian Core plugins：<https://help.obsidian.md/plugins>
- Obsidian Search：<https://help.obsidian.md/Plugins/Search>
- Notion Views, filters, sorts & groups：<https://notion.so/help/views-filters-and-sorts>
- NotebookLM Chat / Sources：<https://support.google.com/notebooklm/answer/16179559>

---

## 2. 设计原则

1. **模型负责解释，应用负责事实**：文件数、片段数、来源清单、新鲜度由 Rust 返回，不让 LLM 猜测目录。
2. **先浏览，后智能**：先让用户看见收录内容和索引状态，再考虑语义摘要、图谱和自动整理。
3. **只读源文件，派生层可管理**：浏览器只读快照和原文，不提供编辑源文件的入口。
4. **轻量可导航**：文件 → 标题 → 片段 → 原文，最多三级，避免复杂文件夹和标签体系。
5. **状态可见**：已同步、已变更、不可用必须一眼可见，降低“AI 引用了旧内容”的风险。

---

## 3. 信息架构

```text
知识库面板
├─ 知识库卡片
│  ├─ 名称 / 状态 / 文件数 / 片段数 / 代际
│  ├─ 使用状态：启用 / 停用 / 归档
│  ├─ 浏览内容
│  ├─ 同步 / 添加文件 / 添加目录 / 添加工作区
│  └─ 删除
└─ 知识库浏览器（三栏）
   ├─ 左：来源文件 → 标题分组
   ├─ 中：片段列表 + 搜索 + 新鲜度筛选
   └─ 右：片段预览 + 打开原文 + 复制 Markdown 引用
```

---

## 4. 核心交互

### 4.1 来源树

- 每个来源显示文件名、片段数和新鲜度圆点。
- 点击文件后，展开该文件的标题分组。
- 点击标题后，中间列表只显示该标题下的片段。
- “全部来源”恢复完整列表。

### 4.2 片段列表

- 默认按来源与行号顺序排列。
- 搜索匹配标题、正文和锚点。
- 新鲜度筛选：全部 / 已同步 / 已变更 / 不可用。
- 每张卡片显示标题、行号、新鲜度和短摘要。
- 点击卡片后，右侧显示完整片段摘录。

### 4.3 原文预览

- 显示标题、来源文件、行号、新鲜度和稳定 `note_id`。
- “打开原文”通过 `knowledge_resolve` 重新校验权限，并按锚点定位。
- “复制 Markdown 引用”生成 `[标题](文件#标题锚点)`。
- 源文件不可用或超出授权范围时，只显示错误，不读取正文。

### 4.4 管理状态

- 启用：参与对话与模板编辑检索。
- 停用：保留索引，但默认不参与检索。
- 归档：与停用类似，用于长期不活跃资料；可随时恢复。

---

## 5. 数据与接口

### 5.1 `knowledge_inventory`

输入：

```json
{ "baseId": "kb-xxx" }
```

输出：

```json
{
  "base": { "id": "kb-xxx", "name": "示例", "status": "ready", "generation": 2 },
  "sources": [
    {
      "id": "src-xxx",
      "displayName": "architecture.md",
      "canonicalPath": "/absolute/path/architecture.md",
      "size": 1234,
      "mtime": 1760000000000,
      "freshness": "fresh",
      "chunkCount": 3,
      "headings": [
        { "title": "知识库设计原则", "lineStart": 3, "chunkCount": 1 }
      ]
    }
  ],
  "chunks": [
    {
      "noteId": "nt-xxx",
      "sourceId": "src-xxx",
      "title": "architecture.md · 知识库设计原则",
      "headingPath": "知识库设计原则",
      "anchorTitle": "知识库设计原则",
      "excerpt": "……",
      "lineRange": [3, 8],
      "freshness": "fresh"
    }
  ]
}
```

### 5.2 权限与性能

- `knowledge_inventory` 复用 `manifest_lock`，避免同步与读取并发冲突。
- 来源仍实时校验：符号链接、文件存在性、canonical path、SourceScope 授权。
- 快照不可读时返回结构化错误，不返回半成品数据。
- 当前样本为 20 文件 / 240 片段；浏览器一次性返回片段摘要，后续若规模扩大再做分页。

---

## 6. 验收标准

- [ ] 用户能从知识库卡片打开“浏览内容”。
- [ ] 左侧能看到所有来源文件、标题分组和片段数。
- [ ] 中间列表支持标题/正文搜索和新鲜度筛选。
- [ ] 点击片段后右侧显示摘要、行号、稳定 ID 和状态。
- [ ] “打开原文”能定位到正确文件与锚点。
- [ ] “复制 Markdown 引用”生成可粘贴的本地引用。
- [ ] 已变更和不可用来源有明确视觉标识。
- [ ] 浏览器不提供编辑源文件的入口。
- [ ] 前端与 Rust 测试通过，GUI 关键路径有记录。

---

## 7. 后续演进（暂缓）

| 功能 | 暂缓原因 | 启动条件 |
|---|---|---|
| 反向引用视图 | 需要会话引用索引和稳定卡片体系 | 用户频繁问“这条资料在哪里用过” |
| 轻量关系图 | 需要节点/边数据和布局算法 | 文件与标题超过 50 个且现有树不够用 |
| 自动 MOC | 容易制造噪音，需要人工确认 | 主题资料超过 100 个文件 |
| 标签与属性管理 | 维护成本高，容易变成笔记软件 | 用户明确需要按项目/领域筛选 |
| 语义摘要与相似推荐 | 引入模型、隐私和成本复杂度 | 词项检索在固定样本上确实不够 |

---

## 8. 本轮实现文件

- 后端：`src-tauri/src/knowledge.rs`、`src-tauri/src/lib.rs`
- 前端：`src/app/knowledge-browser.js`、`src/app/knowledge-panel.js`、`src/app/knowledge-service.js`、`src/app/ipc.js`、`src/app/main.js`、`src/app/i18n.js`、`src/styles.css`
- 测试：`tests/agent.test.mjs`
