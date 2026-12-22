import { isSameOrChildPath, samePath } from './paths.js';

// A user-facing root may differ from its canonical spelling (e.g. /var on macOS).
export function scopeMatchesPath(scope, path, opts) {
  if (!scope || !path) return false;
  const matches = scope.kind === 'file' ? samePath : isSameOrChildPath;
  return matches(path, scope.canonicalRoot, opts) || matches(path, scope.rootPath, opts);
}

export function scopeRootWithin(scope, rootPath, opts) {
  if (!scope || !rootPath) return false;
  return isSameOrChildPath(scope.canonicalRoot, rootPath, opts) || isSameOrChildPath(scope.rootPath, rootPath, opts);
}

export function scopeIsExact(scope, path, opts) {
  return samePath(scope.canonicalRoot, path, opts) || samePath(scope.rootPath, path, opts);
}
