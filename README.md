<p align="left">
  <img src="assets/icon.svg" width="56" height="56" alt="LAME logo" />
</p>

# LAME

**Lightweight AI-assisted Markdown Editor**

[English](README.en.md) · [Releases](https://github.com/Xaytick/LAME/releases)

轻量、跨平台、离线优先的 AI 辅助 Markdown 编辑器。双击即开，左边写右边看，公式图表与本地知识库全部内置，还带一个既懂你资料库、又能精准改文档的 AI 助手。

![分屏编辑 · 浅色主题](docs/screenshot-light.png)

![分屏编辑 · 深色主题](docs/screenshot-dark.png)

![Agent 对话侧边栏](docs/screenshot-agent.png)

![本地知识库侧边栏](docs/screenshot-kb.png)

## 为什么选 LAME

| 常见痛点 | LAME 的做法 |
| --- | --- |
| 装一堆插件才能看公式和图表 | KaTeX、Mermaid、代码高亮全部内置，零插件 |
| Electron 应用起步几百 MB 内存 | Tauri v2 复用系统 WebView，正式包约 12–16 MB |
| 预览和源码对不上、预览里改不了 | 分屏双向滚动同步（支持左右 / 上下自由切换）；预览模式直接在渲染结果上所见即所得编辑，源码随时可切 |
| AI 聊天不懂本地笔记、回答爱编造 | 内置只读本地知识库（BM25 + 向量混合检索），显式勾选注入、严格按来源作答，并带可点击跳回源文件行号的引用标记 |
| AI 改文档要全文重写、又贵又不可控 | Agent 只回补丁指令（`REPLACE` / `DELETE` / `INSERT`），本地按行号打补丁，先看字符级 Diff 再决定是否写入，并记录独立 Git 历史 |
| 写完了还要另找工具导出 | 单文件 HTML / 2 倍长图 PNG / A4 分页 PDF，全部离线生成 |

## 核心功能

### 编辑与预览
- **三种视图与灵活分屏**：源码 / 分屏 / 仅预览；分屏支持**左右 / 上下**一键切换，非分屏模式下点击状态栏方向按钮可自动切回分屏
- **块级所见即所得预览**：预览模式用 CodeMirror 6 原生 decoration 渲染标题、粗斜体、列表、引用、任务框与公式，文字始终可直接编辑并实时回写 Markdown，不闪屏不跳版
- **完整 Markdown 扩展**：GFM 表格、可勾选任务清单、删除线、脚注、定义列表、提示块 `> [!NOTE]`
- **科学排版与图表**：KaTeX 行内 / 独立公式、Mermaid 图表、100+ 语言代码高亮
- **高效编辑细节**：列表自动续写与多级缩进、括号配对、查找替换、中文右键菜单；粘贴截图自动存到同目录 `assets/` 并按 MD5 去重

### 本地知识库（PKM）
- **只读不侵扰**：按文件、目录或当前工作区建立知识库，原始文档严格只读，派生索引保存在应用数据目录
- **个性化 Profile 与智能分块**：支持 `通用 / 工作 / 记忆` 类型、YAML Frontmatter 与路径标签提取、时效性加权、记忆文档按 `##` 原子分块，以及一键接入个人记忆库
- **紧凑侧边栏与三栏浏览器**：侧边栏清晰区分主操作（浏览内容 / 同步）、来源添加与配置菜单；内置三栏知识库浏览器支持按标签筛选、时间排序与片段级预览
- **混合检索与严格溯源**：BM25 关键词 + Embedding 向量混合检索、跨库去重；Agent 回复自动区分「已引用 / 候选参考」来源，点击 `[K1]` 即可跳回原文对应行号

### AI 助手（Agent 面板 `⌘L`）
- **侧边栏对话**：右侧可折叠、可拖宽；会话按工作区保存在本机，支持技能（`SKILL.md`）、问题模板、附件、流式回复与联网开关
- **可控上下文**：文档上下文可选整篇 / 选区 / 关闭，并与选中的本地知识库协同注入；消息与代码块均支持一键复制
- **精准补丁编辑（`⌘J`）**：内置 7 个编辑模板（润色 / 精简 / 扩写 / 排版整理 / 纠错 / 翻译 / 自定义）；走「补丁 → 差异对比 → 逐块勾选/编辑 → 确认写回」流程，本地校验拒绝破坏性全文截断，写回后可 `⌘Z` 撤销
- **独立编辑历史**：可选开启基于私有 Git 仓库（`refs/lame/*`）的 AI 编辑历史追踪，不污染用户自身仓库的分支与提交记录

### 主题与外观
- **6 套内置主题 + 自定义主题卡片**：支持 AI 生成配色、重命名与导入导出，每个主题可独立绑定背景画布、背景图与排版参数
- **中英双语界面**：字体、字号、行高、字距、光标宽度均可精细调节

### 文件与导出
- 多标签、工作区文件树、外部改动自动重载、`⌘P` 快速打开、`⌘⇧F` 全工作区搜索
- 单文件 HTML（图片与字体内联）、2 倍长图 PNG、A4 分页 PDF

## 下载与快速开始

### 直接下载
前往 [Releases](https://github.com/Xaytick/LAME/releases) 下载对应平台最新安装包：
- **macOS (Apple Silicon)**：`LAME-vX.Y.Z-macos-arm64.dmg`，双击打开后将 `LAME.app` 拖入应用程序即可（未公证安装包若首次提示「已损坏」或无法验证开发者，执行一次 `xattr -cr /Applications/LAME.app` 即可打开）
- **Windows x64**：`LAME-vX.Y.Z-windows-x64-setup.exe`，标准 NSIS 安装包（支持中英文向导、桌面/开始菜单快捷方式、`.md` 文件关联与一键卸载，无需管理员权限）

### 本地开发与构建
前置环境：Node ≥ 18、Rust stable；macOS 需 Xcode Command Line Tools，Windows 需 WebView2 + MSVC。

```bash
npm install      # 安装前端依赖
npm run dev      # 开发模式
npm test         # 运行前端与 Agent 单测
npm run build    # 打正式包（.app / .msi / .deb，取决于平台）
```

AI 与 Embedding 能力需在「设置 → AI」填写 OpenAI 兼容的接口地址、模型 ID 与 API Key（密钥只存本机配置文件，权限 `600`）。不内置服务商预设表，按所用服务的官方文档填写即可。

## 常用快捷键

| | | | |
| --- | --- | --- | --- |
| 新建 `⌘N` | 打开 `⌘O` | 保存 `⌘S` | 设置 `⌘,` |
| 快速打开 `⌘P` | 查找 `⌘F` | 工作区搜索 `⇧⌘F` | 导出 HTML `⇧⌘E` |
| Agent 对话 `⌘L` | AI 编辑 `⌘J` | 加粗 `⌘B` | 斜体 `⌘I` |

## 项目结构

```
src/           前端：index.html、styles.css、unified-renderer.js、app/（编辑器 / Agent / 知识库 / 导出 / 设置等）
src-tauri/     Rust 后端：文件命令、本地知识库索引与检索、AI 转发、Git 历史、窗口与打包配置
assets/        icon.svg、welcome.md 等内置资源
docs/          设计文档与界面截图
scripts/       构建辅助脚本（Windows 交叉编译、manifest 注入等）
tests/         前端与 Agent 自动化测试
```

技术栈：Tauri v2 + Rust · CodeMirror 6 · unified/remark · KaTeX · Mermaid。预览渲染器与部分文件命令层移植自 [TizuMark](https://github.com/tizuio/TizuMark-Markdown-Editor)（GPL-3.0），本项目同样以 GPL-3.0 发布，详见 [NOTICE.md](NOTICE.md)。

## 已知边界

- 预览模式下表格、公式、代码块、Mermaid 等结构化内容为只读展示（避免误改结构）；文本块可直接编辑
- 大文档有渲染防抖与缓存，但未做虚拟滚动，十万行级建议拆文件
- 界面支持中英双语；发给 AI 的 system prompt 与编辑模板正文固定用中文以保证模型行为稳定
- 目前主要在 macOS 上实测；Windows 便携版已产出但尚未真机全面验证，Linux 代码路径已写好未实测

## 许可

GPL-3.0。渲染器与部分 Rust 命令来自 TizuMark，按其条款使用与分发，见 [NOTICE.md](NOTICE.md)。
