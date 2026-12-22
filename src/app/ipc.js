// 唯一的后端边界：所有 invoke 只出现在这里（照搬参考实现的 ADR-1）。
// 这一层保持「语义空操作」——resolve 原样返回、reject 原样抛出，不做包装，
// 否则上层对结构化错误（文件不存在/无权限/被占用）的判断会失效。
import { invoke, convertFileSrc } from '@tauri-apps/api/core';
import { getCurrentWindow } from '@tauri-apps/api/window';
import { open as openDialog, save as saveDialog, message as showMessage, ask as showAsk } from '@tauri-apps/plugin-dialog';
import { t as tr, locale as uiLocale } from './i18n.js';

export { convertFileSrc, getCurrentWindow };

const call = (cmd, args) => invoke(cmd, args);

/* ------------------------------------------------------------------ 文件 */
export const readFile = (path) => call('read_file', { path });
export const readImageInRoot = (root, path) => call('read_image_in_root', { root, path });
export const readBundledFile = (filename) => call('read_bundled_file', { filename });
export const writeFile = (path, content) => call('write_file', { path, content });
export const moveFileInRoot = (root, from, to, createDir = false) =>
  call('move_file_in_root', { root, from, to, createDir });
export const writeFileExclusiveInRoot = (root, dest, content, createDir = false) =>
  call('write_file_exclusive_in_root', { root, dest, content, createDir });
export const createFileExclusive = (path, content = '') => call('create_file_exclusive', { path, content });
export const saveBase64File = (path, base64Data) => call('save_base64_file', { path, base64Data });
export const ensureDir = (path) => call('ensure_dir', { path });
export const fileMeta = (path) => call('file_meta', { path });
export const isDirectory = (path) => call('is_directory', { path });
export const listDir = (path, opts = {}) =>
  call('list_dir', {
    path,
    showHidden: opts && opts.showHidden !== undefined ? Boolean(opts.showHidden) : null,
  });
export const renamePath = (from, to, opts = {}) =>
  call('rename_path', {
    from,
    to,
    overwrite: opts && opts.overwrite !== undefined ? Boolean(opts.overwrite) : null,
  });
export const trashPath = (path) => call('trash_path', { path });
export const removePath = (path) => call('remove_path', { path });
export const copyPath = (from, to, opts = {}) =>
  call('copy_path', {
    from,
    to,
    overwrite: opts && opts.overwrite !== undefined ? Boolean(opts.overwrite) : null,
  });
export const movePath = (from, to, opts = {}) =>
  call('move_path', {
    from,
    to,
    overwrite: opts && opts.overwrite !== undefined ? Boolean(opts.overwrite) : null,
  });
export const revealInFolder = (path, isDir) => call('reveal_in_folder', { path, isDir });
export const openPath = (target) => call('open_path', { target });

/* ------------------------------------------------------------------ 监听 */
export const watchFolder = (path) => call('watch_folder', { path });
export const stopWatch = () => call('stop_watch');

/* ------------------------------------------------------------------ 图片 */
export const saveImageToAssets = (bytes, ext, assetsDir) =>
  call('save_image_to_assets', { bytes: Array.from(bytes), ext, assetsDir });
export const fetchImageAsBase64 = (url) => call('fetch_image_as_base64', { url });

/* ------------------------------------------------------------------ 搜索 */
export const searchInFiles = (dir, pattern, caseSensitive, useRegex, extensions = [], opts = {}) =>
  call('search_in_files', {
    dir,
    pattern,
    caseSensitive,
    useRegex,
    extensions,
    operationId: opts && opts.operationId ? String(opts.operationId) : null,
  });
export const searchCancel = (operationId) => call('search_cancel', { operationId });
export const searchFiles = (path, extensions = null, maxResults = 20000, opts = {}) =>
  call('search_files', {
    path,
    extensions,
    maxResults,
    showHidden: opts && opts.showHidden !== undefined ? Boolean(opts.showHidden) : null,
  });

/* ------------------------------------------------------------------ 草稿恢复与诊断 */
export const recoverySaveDraft = (draft) => call('recovery_save_draft', { draft });
export const recoveryDeleteDraft = (draftId) => call('recovery_delete_draft', { draftId });
export const recoveryListDrafts = () => call('recovery_list_drafts');
export const recoveryClearAll = () => call('recovery_clear_all');
export const recoveryMarkSessionStart = (sessionId) => call('recovery_mark_session_start', { sessionId });
export const recoveryMarkCleanExit = (sessionId) => call('recovery_mark_clean_exit', { sessionId });

export const diagLog = (level, source, message, detail = null) =>
  call('diag_log', { level, source, message, detail });
export const diagSummary = () => call('diag_summary');
export const diagExport = (destPath) => call('diag_export', { destPath });
export const diagClear = () => call('diag_clear');

/* ------------------------------------------------------------------ 编辑历史（应用私有 git 仓库） */
export const historyRecord = (docKey, doc, label, meta) =>
  call('history_record', { docKey, doc, label, meta: meta || null });
export const historyList = (docKey) => call('history_list', { docKey });
export const historyDoc = (commitId) => call('history_doc', { commitId });
export const historyRename = (oldDocKey, newDocKey) =>
  call('history_rename', { oldDocKey, newDocKey });
export const historyClear = (docKey) => call('history_clear', { docKey });
export const historyClearAll = () => call('history_clear_all');
export const historyStoragePath = () => call('history_storage_path');

/* ------------------------------------------------------------------ 知识库 */
export const knowledgeList = () => call('knowledge_list');
export const knowledgeInventory = (baseId) => call('knowledge_inventory', { baseId });
export const knowledgeCreate = (name, sources = [], options = null) => {
  const opts = typeof options === 'string' ? { usageStatus: options } : (options || {});
  return call('knowledge_create', {
    name,
    sources,
    usageStatus: opts.usageStatus ?? null,
    profile: opts.profile ?? null,
    globalPinned: opts.globalPinned ?? null,
  });
};
export const knowledgeUpdate = (baseId, name, options = null) => {
  const opts = typeof options === 'string' ? { usageStatus: options } : (options || {});
  return call('knowledge_update', {
    baseId,
    name,
    usageStatus: opts.usageStatus ?? null,
    profile: opts.profile ?? null,
    globalPinned: opts.globalPinned ?? null,
  });
};
export const knowledgeDefaultMemoryDir = () => call('knowledge_default_memory_dir');
export const knowledgeDelete = (baseId) => call('knowledge_delete', { baseId });
export const knowledgeClearAll = () => call('knowledge_clear_all');
export const knowledgeAddSources = (baseId, sources) => call('knowledge_add_sources', { baseId, sources });
export const knowledgeRelocateScopes = (fromPath, toPath) =>
  call('knowledge_relocate_scopes', { fromPath, toPath });
export const knowledgeRemoveSource = (baseId, scopeId) => call('knowledge_remove_source', { baseId, scopeId });
export const knowledgeSync = (baseId, operationId = null) => call('knowledge_sync', { baseId, operationId });
export const knowledgeQuery = (input) => call('knowledge_query', { input });
export const knowledgeResolve = (sourceId, revision = '', options = {}) => call('knowledge_resolve', {
  sourceId,
  revision,
  noteId: options.noteId || null,
  anchorHash: options.anchorHash || null,
  line: options.line ?? null,
});
export const knowledgeFeedback = (noteId, action) => call('knowledge_feedback', { noteId, action });
export const knowledgeCancel = (operationId) => call('knowledge_cancel', { operationId });

/* ------------------------------------------------------------------ 其他 */
export const appDataDir = () => call('app_data_dir');
export const appVersion = () => call('app_version');
export const updateCheck = (manifestUrl = null) => call('update_check', { manifestUrl });
export const updateDownload = (operationId, url, filename, expectedSha256 = null) =>
  call('update_download', { operationId, url, filename, expectedSha256 });
export const updateCancel = (operationId) => call('update_cancel', { operationId });
export const updateOpenInstaller = (path) => call('update_open_installer', { path });
export const listSystemFonts = () => call('list_system_fonts');
export const getPlatform = () => call('platform');
export const getCliArgs = () => call('get_cli_args');
export const windowAction = (action) => call('window_action', { action });
export const quitApp = () => call('quit_app');
export const openDevtools = () => call('open_devtools');
export const setLanguage = (lang) => call('set_language', { lang });
export const getLanguage = () => call('get_language');

/* ------------------------------------------------------------------ AI */
// 所有 AI 请求都经 Rust 转发：密钥只留在 Rust 侧的配置文件里，前端拿不到明文。
export const aiConfigGet = () => call('ai_config_get');
export const aiConfigSet = (cfg) => call('ai_config_set', cfg);
export const aiConfigClearKey = () => call('ai_config_clear_key');
export const aiProfileSave = ({ kind, name, baseUrl, model, apiKey = null, profileId = null }) =>
  call('ai_profile_save', { kind, name, baseUrl, model, apiKey, profileId });
export const aiProfileApply = (kind, id) => call('ai_profile_apply', { kind, id });
export const aiProfileDelete = (kind, id) => call('ai_profile_delete', { kind, id });
// maxTokens / temperature 可按次覆盖：补丁式编辑输出很短，把上限压小既省 token 也更快
export const aiChat = (messages, opts = {}) =>
  call('ai_chat', {
    messages,
    maxTokens: opts.maxTokens ?? null,
    temperature: opts.temperature ?? null,
  });
export const aiChatStream = (requestId, messages, opts = {}) =>
  call('ai_chat_stream', {
    requestId,
    messages,
    maxTokens: opts.maxTokens ?? null,
    temperature: opts.temperature ?? null,
    webSearch: opts.webSearch ?? false,
  });
export const aiChatStreamCancel = (requestId) => call('ai_chat_stream_cancel', { requestId });
export const aiTest = () => call('ai_test');
export const aiEmbeddingTest = () => call('ai_embedding_test');
export const aiRerankTest = () => call('ai_rerank_test');
export const aiModels = () => call('ai_models');

/* ------------------------------------------------------------------ 对话框 */
function getMdFilters() {
  return [
    { name: 'Markdown', extensions: ['md', 'markdown', 'mdown', 'mkd', 'txt'] },
    { name: tr('ipc.filterAllFiles'), extensions: ['*'] },
  ];
}

export async function pickFiles({ multiple = true } = {}) {
  const res = await openDialog({ multiple, directory: false, filters: getMdFilters() });
  if (!res) return [];
  return Array.isArray(res) ? res : [res];
}

export async function pickAnyFiles() {
  const res = await openDialog({
    multiple: true,
    directory: false,
    filters: [
      {
        name: tr('ipc.filterFilesImages'),
        extensions: ['md', 'markdown', 'mdown', 'mkd', 'txt', 'json', 'yaml', 'yml', 'js', 'ts', 'css', 'html', 'png', 'jpg', 'jpeg', 'gif', 'webp', 'svg', 'pdf'],
      },
      { name: tr('ipc.filterAllFiles'), extensions: ['*'] },
    ],
  });
  if (!res) return [];
  return Array.isArray(res) ? res : [res];
}

export async function pickFolder() {
  const res = await openDialog({ directory: true, multiple: false });
  return res || null;
}

export async function pickSavePath(defaultPath, filters = null) {
  return saveDialog({ defaultPath, filters: filters || getMdFilters() });
}

export async function pickExportPath(defaultPath, filters) {
  return saveDialog({ defaultPath, filters });
}

export async function confirmDialog(text, { title = 'LAME', kind = 'warning' } = {}) {
  return showAsk(text, { title, kind });
}

export async function alertDialog(text, { title = 'LAME', kind = 'info' } = {}) {
  return showMessage(text, { title, kind });
}

/* ------------------------------------------------------------------ 错误映射 */
const ERROR_KEY_BY_KIND = {
  TrashUnavailable: 'ipc.errTrash',
  NotFound: 'ipc.errNotFound',
  PermissionDenied: 'ipc.errPermission',
  Locked: 'ipc.errLocked',
  Io: 'ipc.errIo',
  Binary: 'ipc.errBinary',
  TooLarge: 'ipc.errTooLarge',
  AlreadyExists: 'ipc.errExists',
};

const ERROR_KEY_BY_CODE = {
  E_NOT_FOUND: 'ipc.errNotFound',
  E_PERMISSION: 'ipc.errPermission',
  E_LOCKED: 'ipc.errLocked',
  E_IO: 'ipc.errIo',
  E_BINARY: 'ipc.errBinary',
  E_TOO_LARGE: 'ipc.errTooLarge',
  E_ALREADY_EXISTS: 'ipc.errExists',
};

/** 把 Rust 侧的结构化错误（JSON 字符串）翻译成一句人话（跟随当前界面语言）。 */
export function describeError(err) {
  const raw = typeof err === 'string' ? err : err && err.message ? err.message : String(err);
  try {
    const parsed = JSON.parse(raw);
    if (parsed && parsed.domain === 'knowledge') {
      return parsed.message || raw;
    }
    const key =
      (parsed.kind && ERROR_KEY_BY_KIND[parsed.kind]) ||
      (parsed.code && ERROR_KEY_BY_CODE[parsed.code]);
    if (key) {
      const base = tr(key);
      const sep = uiLocale() === 'en' ? ': ' : '：';
      return parsed.path ? `${base}${sep}${parsed.path}` : base;
    }
    return parsed.message || raw;
  } catch (_) {
    return raw;
  }
}
