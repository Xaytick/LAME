// 知识库来源范围的纯路径匹配：供自动更新对账使用。
// 全部按字符串归一化处理，不访问文件系统；权限的最终校验仍在 Rust 后端完成。

function normalizePath(value) {
  return String(value || '')
    .replace(/\\/g, '/')
    .replace(/\/+$/, '')
    .toLowerCase();
}

/** 路径是否位于某个来源范围内。文件范围要求完全相等，目录/工作区范围包含自身与子路径。 */
export function scopeMatchesPath(scope, path) {
  if (!scope || !path) return false;
  const root = normalizePath(scope.canonicalRoot || scope.rootPath);
  const target = normalizePath(path);
  if (!root || !target) return false;
  if (scope.kind === 'file') return target === root;
  return target === root || target.startsWith(`${root}/`);
}

/** 来源范围本身是否位于给定根路径下（用于只同步当前工作区涉及的库）。 */
export function scopeRootWithin(scope, rootPath) {
  if (!scope || !rootPath) return false;
  const root = normalizePath(scope.canonicalRoot || scope.rootPath);
  const parent = normalizePath(rootPath);
  if (!root || !parent) return false;
  return root === parent || root.startsWith(`${parent}/`);
}
