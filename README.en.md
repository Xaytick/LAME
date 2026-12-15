<p align="left">
  <img src="assets/icon.svg" width="56" height="56" alt="LAME logo" />
</p>

# LAME

**Lightweight AI-assisted Markdown Editor**

[中文](README.md) · [Releases](https://github.com/Xaytick/LAME/releases)

A lightweight, cross-platform, offline-first AI-assisted Markdown editor. Double-click to open, write on the left and preview on the right, with math, diagrams, and a local personal knowledge base built in — plus an AI assistant that reads your notes accurately and edits documents with line-level precision.

![Split view · light theme](docs/screenshot-light.png)

![Split view · dark theme](docs/screenshot-dark.png)

![Agent sidebar](docs/screenshot-agent.png)

![Local Knowledge Base sidebar](docs/screenshot-kb.png)

## Why LAME

| Common pain | How LAME solves it |
| --- | --- |
| Plugins needed just to render math and diagrams | KaTeX, Mermaid and syntax highlighting built in — zero plugins |
| Electron apps eating hundreds of MB | Tauri v2 reuses the system WebView; the release package is ~12–16 MB |
| Source and preview drifting apart, preview not editable | Synchronized split scrolling (horizontal & vertical toggle); edit rendered text directly in preview mode with live Markdown sync |
| AI chat knows nothing about local notes or hallucinates | Built-in read-only local Knowledge Base (hybrid BM25 + vector search) with explicit per-chat selection and clickable line-level source citations |
| AI rewriting the whole document — slow and unpredictable | The agent returns patches (`REPLACE` / `DELETE` / `INSERT`) applied locally by line number; review character-level diffs before writing, backed by isolated Git history |
| Export requires yet another tool | Single-file HTML, 2× long-image PNG and A4-paginated PDF, all generated offline |

## Features

### Editing & Preview
- **Three views & flexible split**: source / split / preview. Split view supports one-click **horizontal / vertical** switching, and clicking the status-bar direction toggle from source or preview mode automatically enters split mode
- **Block-level WYSIWYG preview**: native CodeMirror 6 decorations render headings, emphasis, lists, quotes, task boxes and math in place while text stays editable and synced back to Markdown with no flicker or cursor jumps
- **Rich Markdown extensions**: GFM tables, interactive task lists, strikethrough, footnotes, definition lists and `> [!NOTE]` callouts
- **Math & diagrams**: KaTeX inline / block math, Mermaid diagrams, syntax highlighting for 100+ languages
- **Polished editing workflow**: list continuation and nested indentation, bracket pairing, find & replace, custom context menu; pasted screenshots are saved to a local `assets/` folder and de-duplicated by MD5

### Local Knowledge Base (PKM)
- **Strictly read-only**: add files, folders or workspaces as knowledge scopes; original files are never modified, and derived indexes live in the app data directory
- **Personalized profiles & smart chunking**: `General / Work / Memory` profiles with YAML Frontmatter and path tag extraction, recency boost, atomic `##` section chunking for memory notes, and one-click Agent memory onboarding
- **Clean sidebar & 3-pane browser**: streamlined sidebar cards with clear primary actions (`Browse` / `Sync`), source picker and overflow menu, plus a built-in 3-pane Knowledge Base Browser with tag filters, recency sort and chunk inspection
- **Hybrid retrieval & verifiable citations**: BM25 keyword + embedding vector hybrid search with cross-KB deduplication; replies separate cited vs. candidate references, and clicking `[K1]` jumps straight to the source file and line

### AI Agent (`⌘L`)
- **Collapsible right sidebar**: resizable width, per-workspace persistent sessions, reusable skills (`SKILL.md`), prompt templates, attachments and streaming replies
- **Scoped context**: choose whole file, selection, or off — combined cleanly with selected local Knowledge Bases; one-click copy for replies and code blocks
- **Patch-based AI editing (`⌘J`)**: seven built-in templates (polish / condense / expand / reformat / proofread / translate / custom); flows through patch → diff review → per-hunk selection/editing → confirmed write-back with full `⌘Z` undo and local validation against malformed truncation
- **Isolated edit history**: optional private Git repository (`refs/lame/*`) tracks AI edits without touching your own repository branches or commit log

### Themes & Appearance
- **Six built-in themes + custom theme cards**: AI-generated palettes, rename/import/export, and per-theme background canvas, wallpaper and typography settings
- **Bilingual UI (Chinese / English)**: configurable fonts, font size, line height, letter spacing and cursor width

### Files & Export
- Multiple tabs, workspace file tree, auto-reload on external changes, `⌘P` quick open, `⌘⇧F` workspace search
- Single-file HTML (inlined images and fonts), 2× long-image PNG, A4-paginated PDF

## Download & Getting Started

### Prebuilt Downloads
Grab the latest installer from [Releases](https://github.com/Xaytick/LAME/releases):
- **macOS (Apple Silicon)**: `LAME-vX.Y.Z-macos-arm64.dmg` — open and drag `LAME.app` to Applications (if macOS Gatekeeper warns on first launch due to no Apple notarization, run `xattr -cr /Applications/LAME.app` once)
- **Windows x64**: `LAME-vX.Y.Z-windows-x64-setup.exe` — standard NSIS installer (Chinese/English wizard, Start Menu & desktop shortcuts, `.md` file association, per-user install with no admin prompt)

### Build from Source
Requirements: Node ≥ 18, Rust stable; Xcode Command Line Tools on macOS, WebView2 + MSVC on Windows.

```bash
npm install      # install frontend dependencies
npm run dev      # development mode
npm test         # run frontend & agent unit tests
npm run build    # release build (.app / .msi / .deb, depending on platform)
```

For AI and Embedding features, open Settings → AI and enter an OpenAI-compatible base URL, model ID and API key (stored locally with `600` permissions). There is no built-in provider preset table — follow your provider's official docs.

## Common Shortcuts

| | | | |
| --- | --- | --- | --- |
| New `⌘N` | Open `⌘O` | Save `⌘S` | Settings `⌘,` |
| Quick open `⌘P` | Find `⌘F` | Workspace search `⇧⌘F` | Export HTML `⇧⌘E` |
| Agent `⌘L` | AI edit `⌘J` | Bold `⌘B` | Italic `⌘I` |

## Project Layout

```
src/           Frontend: index.html, styles.css, unified-renderer.js, app/ (editor, agent, knowledge base, export, settings, ...)
src-tauri/     Rust backend: file commands, local KB indexing & retrieval, AI proxy, Git history, window and packaging config
assets/        Bundled resources such as icon.svg and welcome.md
docs/          Design documents and README screenshots
scripts/       Build helpers (Windows cross-compilation, manifest injection, etc.)
tests/         Frontend and agent unit tests
```

Stack: Tauri v2 + Rust · CodeMirror 6 · unified/remark · KaTeX · Mermaid. The preview renderer and some file commands were ported from [TizuMark](https://github.com/tizuio/TizuMark-Markdown-Editor) (GPL-3.0); this project is also released under GPL-3.0 — see [NOTICE.md](NOTICE.md).

## Known Limits

- In preview mode, structured content such as tables, math, code blocks and Mermaid diagrams is read-only to avoid accidental corruption; text blocks are directly editable
- Large documents use render debouncing and caching but no virtual scrolling — split files beyond ~100k lines
- The UI is bilingual; system prompts and editing templates stay in Chinese for stable model behavior
- Primarily tested on macOS; a Windows portable build is produced but not yet fully verified on real hardware, and the Linux code path is written but untested

## License

GPL-3.0. The renderer and some Rust commands come from TizuMark and are used and distributed under its GPL-3.0 terms — see [NOTICE.md](NOTICE.md).
