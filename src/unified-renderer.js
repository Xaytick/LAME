const { convertMd2Tables } = require('./md2/scan.js');
const { renderTable: renderMd2Table } = require('./md2/html.js');

const {
  nextPlaceholderToken,
  escapeHTML,
  sanitizeHTML,
} = require('./renderer/sanitize.js');
const {
  extractFrontmatter,
  restoreFrontmatter,
} = require('./renderer/frontmatter.js');
const {
  guardMathBlocks,
  convertMathFences,
  restoreMathBlocks,
} = require('./renderer/math.js');
const {
  isRenderingMd2Cell,
  renderMd2CellContent,
  remapLineMap,
  convertContainerTables,
} = require('./renderer/tables.js');
const {
  normalizeEmptyTaskItems,
  normalizeListIndentation,
  getUnifiedProcessor,
} = require('./renderer/processor.js');
const {
  guardWikilinkImages,
  restoreWikilinkImages,
  convertAlerts,
  restoreAlerts,
  convertDefLists,
  extractAbbreviations,
  embedAbbrData,
  convertHighlights,
} = require('./renderer/syntax-ext.js');
const {
  extractFootnotes,
  renderFootnotes,
} = require('./renderer/footnotes.js');
const {
  createRenderMarkdownBlocks,
} = require('./renderer/blocks.js');

function renderMarkdown(content, options) {
  const opts = options || {};
  const softBreaks = opts.softBreaks === true;
  const extendedSyntax = opts.extendedSyntax !== false;
  const inAlert = opts._inAlert === true;
  const alertDepth = opts._alertDepth || 0;
  const phToken = opts._phToken || nextPlaceholderToken();

  // 0. 统一换行符为 LF 并去除文档首部 BOM
  content = String(content == null ? '' : content).replace(/^\uFEFF/, '').replace(/\r\n/g, '\n').replace(/\r/g, '\n');

  // 0.1 顶层 YAML Frontmatter → 折叠属性条（行数零偏移）
  let fmEntries = null;
  if (!inAlert && !isRenderingMd2Cell()) {
    const fmResult = extractFrontmatter(content, phToken);
    content = fmResult.content;
    fmEntries = fmResult.entries;
  }

  // 0.2 GitHub 风格数学围栏（```math / ```latex / ```tex）→ $$...$$
  content = convertMathFences(content);

  // 0.25 空任务项补占位
  content = normalizeEmptyTaskItems(content);

  // 0.5 列表缩进归一化（返回规范行 → 原始行号映射）
  const norm = normalizeListIndentation(content, opts.tabSize);
  content = norm.text;
  let listLineMap = norm.lineMap;
  if (Array.isArray(opts._overrideLineMap) && opts._overrideLineMap.length) {
    listLineMap = listLineMap.map((n) => opts._overrideLineMap[n - 1] || n);
  }

  // 1. Extract abbreviations (with fence guard)
  const abbrResult = inAlert ? { content, abbreviations: [] } : extractAbbreviations(content);
  const abbreviations = abbrResult.abbreviations;

  // 2. Convert alerts (> [!NOTE] / >[!NOTE]) BEFORE math guard so code fences & math
  // inside alerts are rendered cleanly via isolated recursive pipeline without corrupting outer doc.
  let alertBlocks = [];
  let processed = abbrResult.content;
  if (alertDepth < 8) {
    const alertResult = convertAlerts(processed, phToken, listLineMap);
    processed = alertResult.content;
    alertBlocks = alertResult.alertBlocks;
  }

  // 3. Guard math blocks (shares placeholders array with outer doc when inside an alert)
  const mathResult = guardMathBlocks(processed, phToken, opts._sharedMathPlaceholders);
  const placeholders = mathResult.placeholders;
  processed = mathResult.content;

  // 4. Convert definition lists (with fence guard + inline Markdown)
  processed = convertDefLists(processed);

  // 4.2 md2 表格（仅顶层、非重入时）+ 同步更新 listLineMap 防止后续行号偏移
  if (!isRenderingMd2Cell()) {
    const beforeMd2 = processed;
    const afterMd2 = convertMd2Tables(beforeMd2, {
      renderTable: renderMd2Table,
      renderCellContent: (text) => renderMd2CellContent(text, renderMarkdown),
    });
    if (afterMd2 !== beforeMd2) {
      listLineMap = remapLineMap(beforeMd2.split('\n'), afterMd2.split('\n'), listLineMap);
      processed = afterMd2;
    }
  }

  // 4.5 Convert container-embedded tables (skips .md2-error & <pre>, updates listLineMap)
  const ctResult = convertContainerTables(processed, listLineMap);
  processed = ctResult.text;
  listLineMap = ctResult.lineMap;

  // 4.6 Extract footnotes (only at top-level)
  let footnoteDefs = [];
  if (!inAlert && !isRenderingMd2Cell()) {
    const footnoteResult = extractFootnotes(processed);
    processed = footnoteResult.content;
    footnoteDefs = footnoteResult.definitions;
  }

  // 4.7 守卫 Obsidian 图片嵌入 ![[图片路径]]
  const wikiImgResult = guardWikilinkImages(processed, phToken);
  processed = wikiImgResult.content;

  // 5. Unified pipeline
  let html;
  try {
    html = getUnifiedProcessor(softBreaks).processSync(processed).toString();
  } catch (e) {
    console.error('Unified rendering error:', e);
    return '<pre>' + escapeHTML(content) + '</pre>';
  }

  // 6. 还原当前层 data-source-line（必须在还原 alert 内容之前，避免把 alert 已还原的行号二次映射）
  if (listLineMap && listLineMap.length) {
    html = html.replace(/data-source-line="(\d+)"/g, (m, n) => {
      const orig = listLineMap[parseInt(n, 10) - 1];
      return orig ? `data-source-line="${orig}"` : m;
    });
  }

  // 7. Restore alert blocks (alert body shares outer math placeholders)
  if (alertBlocks.length > 0) {
    html = restoreAlerts(html, alertBlocks, phToken, {
      softBreaks,
      extendedSyntax,
      tabSize: opts.tabSize,
      _alertDepth: alertDepth,
      _phToken: phToken,
      _sharedMathPlaceholders: placeholders,
    }, renderMarkdown);
  }

  // 8. Restore YAML frontmatter pill
  if (fmEntries && fmEntries.length > 0) {
    html = restoreFrontmatter(html, fmEntries, phToken);
  }

  // 8.5 Restore Obsidian wikilink images
  html = restoreWikilinkImages(html, wikiImgResult.embeds, phToken);

  // 9. Defense-in-depth HTML sanitization
  html = sanitizeHTML(html);

  // 9b. Inject referrerpolicy="no-referrer" on <img> (without duplicating)
  html = html.replace(/<img\b([^>]*)>/g, (m, attrs) =>
    /\breferrerpolicy\s*=/i.test(attrs) ? m : '<img' + attrs + ' referrerpolicy="no-referrer">'
  );

  // 10. Convert ==highlight== BEFORE restoring math placeholders (math-safe)
  if (extendedSyntax && !inAlert) {
    html = convertHighlights(html);
  }

  // 11. Render footnotes BEFORE restoring math placeholders (math-safe)
  if (!inAlert && footnoteDefs.length > 0) {
    html = renderFootnotes(html, footnoteDefs);
  }

  // 12. Restore math blocks (both top-level and inside alerts)
  if (!inAlert) {
    html = restoreMathBlocks(html, placeholders, phToken);
  }

  // 13. Embed abbreviation data (only if present)
  if (!inAlert && abbreviations.length > 0) {
    html = embedAbbrData(html, abbreviations);
  }

  return html;
}

const renderMarkdownBlocks = createRenderMarkdownBlocks(renderMarkdown);

// Export for Node.js bundling; also expose as global for browser
if (typeof module !== 'undefined' && module.exports) {
  module.exports = { renderMarkdown, renderMarkdownBlocks };
}
return { renderMarkdown, renderMarkdownBlocks };
