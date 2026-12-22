// Lexical paths only. Filesystem identity and permissions are checked by Rust.
export function isCaseInsensitivePlatform(os = globalThis.document?.documentElement?.dataset?.os || globalThis.process?.platform) {
  return ['macos', 'darwin', 'windows', 'win32'].includes(os);
}

export function sepFor(value) {
  return String(value ?? '').includes('\\') ? '\\' : '/';
}

function rootOf(path) {
  return path.match(/^(?:[a-z]:\/|\/\/[^/]+(?:\/[^/]+)?|\/)/i)?.[0] ?? '';
}

export function normalizePath(value, { caseInsensitive = false } = {}) {
  if (!value) return '';
  const raw = String(value).replaceAll('\\', '/')
    .replace(/^\/\/[?.]\/UNC\//i, '//').replace(/^\/\/[?.]\//, '');
  const path = raw.replace(/^\/{3,}/, '/').replace(/([^/])\/{2,}/g, '$1/');
  const root = rootOf(path);
  const parts = [];
  for (const part of path.slice(root.length).split('/')) {
    if (!part || part === '.') continue;
    if (part !== '..') parts.push(part);
    else if (parts.length && parts.at(-1) !== '..') parts.pop();
    else if (!root) parts.push(part);
  }
  const slash = root && !root.endsWith('/') && parts.length ? '/' : '';
  const result = root + slash + parts.join('/') || '.';
  return caseInsensitive ? result.toLowerCase() : result;
}

export function basename(value) {
  const path = normalizePath(value);
  return path.slice(path.lastIndexOf('/') + 1) || path;
}

export function dirname(value) {
  const path = normalizePath(value);
  const root = rootOf(path);
  const end = path.lastIndexOf('/');
  return (end < root.length ? root : path.slice(0, end)).replaceAll('/', sepFor(value));
}

export function joinPath(parent, child) {
  const path = parent && child ? parent.replace(/[\\/]+$/, '') + '/' + child.replace(/^[\\/]+/, '') : parent || child;
  return normalizePath(path).replaceAll('/', sepFor(parent || child));
}

function comparison(opts) {
  return { caseInsensitive: opts?.caseInsensitive ?? isCaseInsensitivePlatform(opts?.os) };
}

export function samePath(a, b, opts) {
  const mode = comparison(opts);
  return !!a && !!b && normalizePath(a, mode) === normalizePath(b, mode);
}

export function relativeToWorkspace(fullPath, workspace, opts) {
  if (!fullPath || !workspace) return null;
  const mode = comparison(opts);
  const full = normalizePath(fullPath);
  const target = mode.caseInsensitive ? full.toLowerCase() : full;
  const parent = normalizePath(workspace, mode);
  if (parent === target) return '';
  if (parent === '.') return rootOf(full) || /^\.\.(\/|$)/.test(full) ? null : full;
  if (rootOf(target) !== rootOf(parent)) return null;
  const prefix = parent.endsWith('/') ? parent : parent + '/';
  if (!target.startsWith(prefix)) return null;
  // Folding a Unicode segment can change its length. Keep the original spelling.
  return full.split('/').slice(prefix.split('/').length - 1).join('/');
}

export function isSameOrChildPath(child, parent, opts) {
  return relativeToWorkspace(child, parent, opts) !== null;
}

export function shortenHomePath(fullPath) {
  return normalizePath(fullPath).replace(/^(?:\/Users|\/home|[a-z]:\/Users)\/[^/]+(?=\/|$)/i, '~');
}

export function formatDisplayPath(fullPath, workspace, opts) {
  const full = normalizePath(fullPath);
  const name = basename(full);
  const relative = relativeToWorkspace(full, workspace, opts);
  const inWorkspace = relative !== null;
  const display = inWorkspace ? relative || name : shortenHomePath(full);
  return { full, name, dir: dirname(inWorkspace ? relative : display), display, relative, inWorkspace };
}

function relativeLink(target, from, opts) {
  const base = dirname(normalizePath(from)) || '.';
  const mode = comparison(opts);
  const root = rootOf(target);
  const baseRoot = rootOf(base);
  const key = text => mode.caseInsensitive ? text.toLowerCase() : text;
  if (key(root) !== key(baseRoot)) return null;
  const parts = (path, start) => path.slice(start.length).split('/').filter(s => s && s !== '.');
  const a = parts(base, baseRoot);
  const b = parts(target, root);
  let i = 0;
  while (i < a.length && i < b.length && key(a[i]) === key(b[i])) i++;
  return [...a.slice(i).map(() => '..'), ...b.slice(i)].join('/') || '.';
}

export function formatMarkdownLink(targetPath, fromDocPath, workspace, { label, ...opts } = {}) {
  const target = normalizePath(targetPath);
  const name = basename(target);
  const relative = fromDocPath ? relativeLink(target, fromDocPath, opts) : relativeToWorkspace(target, workspace, opts);
  // Different volumes cannot be addressed by a relative link.
  const dest = relative ?? (fromDocPath ? target : name);
  const encoded = (dest || '.').replace(/[\s%#?()<>\[\]]/gu, ch =>
    ch === '(' ? '%28' : ch === ')' ? '%29' : encodeURIComponent(ch));
  const title = (label ?? name).replace(/[\\[\]]/g, '\\$&');
  return `[${title}](${encoded})`;
}

export function rebasePathPrefix(targetPath, oldPrefix, newPrefix, opts) {
  const tail = relativeToWorkspace(targetPath, oldPrefix, opts);
  if (tail === null || !newPrefix) return null;
  if (!tail) return newPrefix;
  return joinPath(newPrefix, tail).replace(/[\\/]/g, sepFor(targetPath));
}
