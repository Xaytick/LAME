---
description: FeatherMark / LAME 项目级交付规则：大更新完成后自动执行 Tauri 桌面端打包与签名校验。
---

# FeatherMark / LAME 工作区开发与交付规则

## 大更新完成后自动打包

完成**大更新**（新功能开发、跨模块重构、编辑器/预览/Agent/知识库核心行为改动、Rust/Tauri 后端改动、或多阶段协作交付）且所有相关自动化测试通过后，**必须自动执行桌面端 Release 打包**，不得仅停留在 `npm run assets` 前端构建阶段：

1. **前置验证**：先确保相关自动化测试全部通过（按改动范围运行 `node tests/editor.test.mjs`、`node tests/kb-ux.test.mjs`、`node tests/agent.test.mjs` 等）。
2. **自动打包**：执行 `npm run build`（自动运行 `node build.mjs` 与 `tauri build`）。
3. **macOS 签名校验**：在 macOS 环境下打包完成后，运行 `codesign --verify --deep --strict --verbose=2 src-tauri/target/release/bundle/macos/LAME.app` 确认签名有效。
4. **交付汇报**：在最终回复中附上产物路径（`.app` / `.dmg`）、包体大小与签名校验结果。

### 例外（无需自动打包）

- 纯文档/注释/README 修改、只读问答与代码调研，或单行微小修正且用户未要求打包时，可跳过 `npm run build` 以节省时间。
- 用户明确要求仅做源码改动或先跑 `npm run dev` 调试时，按用户指示执行。
