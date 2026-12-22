import { validateRule } from './schema.js';

const definitions = [
  {
    presetId: 'summary', names: ['自动补摘要与标签', 'Add summary and tags'],
    examples: ['保存文档时自动用 AI 补充缺少的摘要和标签', 'On save, use AI to fill missing summaries and tags.'],
    actions: [{ type: 'ai_frontmatter', fields: ['summary', 'tags'] }],
  },
  {
    presetId: 'archive', names: ['归档已完成文档', 'Archive completed notes'],
    examples: ['保存时自动将 status 为 done 的文档移至 archive', 'On save, move notes with status done into archive.'],
    conditions: { frontmatter: [{ key: 'status', op: 'equals', value: 'done' }] },
    actions: [{ type: 'move_file', targetDir: 'archive' }],
  },
  {
    presetId: 'weekly', names: ['导出周报', 'Export weekly reports'],
    examples: ['保存 weekly 目录下的周报时自动导出 HTML 到 exports', 'On save, export HTML for reports under weekly into exports.'],
    conditions: { pathGlob: 'weekly/**/*.md' },
    actions: [{ type: 'export_doc', format: 'html', outputDir: 'exports' }],
  },
  {
    presetId: 'format', names: ['整理排版并同步', 'Format and sync'],
    examples: ['帮我建一个手动流程，整理排版并同步知识库', 'Create a manual workflow to format this note and sync the knowledge base.'],
    instructions: ['整理 Markdown 排版，保留原意。', 'Format the Markdown without changing its meaning.'],
  },
];

export function getAutomationGuide(lang = 'zh') {
  const i = Number(lang.startsWith('en'));
  return {
    help: i ? 'Choose a preset or describe a workflow. Try it on this note before enabling it.'
      : '选择预设或用一句话描述流程。先用当前文档试跑，再决定是否启用。',
    examples: definitions.map(d => ({ id: d.presetId, text: d.examples[i] })),
    presets: definitions.map(d => validateRule({
      version: 1, presetId: d.presetId, name: d.names[i], description: d.examples[i],
      trigger: { type: d.instructions ? 'manual' : 'on_save' },
      conditions: d.conditions,
      actions: d.instructions ? [
        { type: 'ai_transform', instruction: d.instructions[i], applyMode: 'review' },
        { type: 'sync_knowledge' },
      ] : d.actions,
    })),
  };
}
