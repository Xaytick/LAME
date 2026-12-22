// Persistent custom template store backed by localStorage with strict validation and error propagation.

import { validateTemplate } from './schema.js';

const STORAGE_KEY = 'lame.templates.custom.v1';
const MAX_CUSTOM_TEMPLATES = 100;
const EXPORT_APP = 'LAME';
const EXPORT_TYPE = 'document-template';
const EXPORT_VERSION = 1;

function formatError(err, fallback = 'Unknown storage error') {
  if (!err) return fallback;
  if (typeof err === 'string') return err;
  return err.message || err.name || fallback;
}

function generateId() {
  if (globalThis.crypto && typeof globalThis.crypto.randomUUID === 'function') {
    return 'tpl-' + globalThis.crypto.randomUUID();
  }
  return 'tpl-' + Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 10);
}

function cloneItem(item) {
  return {
    ...item,
    tags: Array.isArray(item.tags) ? item.tags.slice() : [],
  };
}

function isPlainObject(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function disambiguateName(name, existingNames) {
  const used = new Set(existingNames.map((n) => String(n || '').trim().toLowerCase()));
  const base = name.trim();
  if (!used.has(base.toLowerCase())) return base;

  for (let n = 2; n <= 999; n++) {
    const suffix = ` (${n})`;
    const candidate = base.slice(0, Math.max(1, 40 - suffix.length)).trimEnd() + suffix;
    if (!used.has(candidate.toLowerCase())) return candidate;
  }
  return base.slice(0, 34).trimEnd() + ' (dup)';
}

function parseImportSource(rawJsonOrObj) {
  let parsed = rawJsonOrObj;
  if (typeof rawJsonOrObj === 'string') {
    const trimmed = rawJsonOrObj.trim();
    if (!trimmed) {
      return { ok: false, error: 'Import JSON is empty' };
    }
    try {
      parsed = JSON.parse(trimmed);
    } catch (err) {
      return { ok: false, error: `Invalid JSON: ${formatError(err)}` };
    }
  }

  if (!isPlainObject(parsed)) {
    return { ok: false, error: 'Import payload must be a JSON object' };
  }

  const hasEnvelopeMeta = parsed.app !== undefined || parsed.type !== undefined || parsed.version !== undefined;
  if (hasEnvelopeMeta) {
    if (parsed.app !== EXPORT_APP) {
      return { ok: false, error: `Unsupported template app: ${String(parsed.app)}` };
    }
    if (parsed.type !== EXPORT_TYPE) {
      return { ok: false, error: `Unsupported template type: ${String(parsed.type)}` };
    }
    if (parsed.version !== EXPORT_VERSION) {
      return { ok: false, error: `Unsupported template version: ${String(parsed.version)}` };
    }
    if (parsed.template !== undefined) {
      if (!isPlainObject(parsed.template)) {
        return { ok: false, error: 'Import envelope template field must be an object' };
      }
      return { ok: true, value: parsed.template };
    }
  }

  return { ok: true, value: parsed };
}

export function createTemplateStore(workspaceKey = '', storage) {
  const wsTag = typeof workspaceKey === 'string' ? workspaceKey.trim().slice(0, 256) : '';

  function getBackend() {
    const backend = storage ?? globalThis.localStorage;
    if (!backend || typeof backend.getItem !== 'function' || typeof backend.setItem !== 'function') {
      throw new Error('LocalStorage backend is unavailable');
    }
    return backend;
  }

  function loadAll() {
    const backend = getBackend();
    const raw = backend.getItem(STORAGE_KEY);
    if (raw === null || raw === undefined) {
      return [];
    }
    let parsed;
    try {
      parsed = JSON.parse(raw);
    } catch (err) {
      throw new Error(`Corrupted custom template store: ${formatError(err)}`);
    }
    if (!isPlainObject(parsed) || !Array.isArray(parsed.items)) {
      throw new Error('Invalid custom template store format');
    }
    const items = [];
    for (const entry of parsed.items) {
      if (!isPlainObject(entry) || typeof entry.id !== 'string' || !entry.id.trim()) {
        throw new Error('Invalid custom template record');
      }
      const checked = validateTemplate(entry);
      if (!checked.ok) {
        throw new Error(`Invalid stored template (${entry.id}): ${checked.error}`);
      }
      items.push({
        id: entry.id,
        builtin: false,
        ...checked.value,
        workspace: typeof entry.workspace === 'string' ? entry.workspace : '',
        createdAt: Number.isFinite(entry.createdAt) ? entry.createdAt : 0,
        updatedAt: Number.isFinite(entry.updatedAt) ? entry.updatedAt : 0,
      });
    }
    return items;
  }

  function persistAll(items) {
    const backend = getBackend();
    backend.setItem(STORAGE_KEY, JSON.stringify({ version: EXPORT_VERSION, items }));
  }

  function run(fn) {
    try {
      return fn();
    } catch (err) {
      return {
        ok: false,
        error: formatError(err),
        code: (err && err.name) || 'StorageError',
      };
    }
  }

  return {
    listCustom() {
      return run(() => ({
        ok: true,
        value: loadAll().map(cloneItem),
      }));
    },

    getCustom(id) {
      return run(() => {
        if (typeof id !== 'string' || !id.trim()) {
          return { ok: false, error: 'Template id must be a non-empty string' };
        }
        const match = loadAll().find((item) => item.id === id);
        return { ok: true, value: match ? cloneItem(match) : null };
      });
    },

    saveCustom(tpl) {
      return run(() => {
        const checked = validateTemplate(tpl);
        if (!checked.ok) {
          return { ok: false, error: checked.error };
        }
        const items = loadAll();
        if (items.length >= MAX_CUSTOM_TEMPLATES) {
          return { ok: false, error: `Template limit reached (max ${MAX_CUSTOM_TEMPLATES})` };
        }
        const now = Date.now();
        const record = {
          id: generateId(),
          builtin: false,
          ...checked.value,
          workspace: wsTag,
          createdAt: now,
          updatedAt: now,
        };
        items.unshift(record);
        persistAll(items);
        return { ok: true, value: cloneItem(record) };
      });
    },

    updateCustom(id, patch) {
      return run(() => {
        if (typeof id !== 'string' || !id.trim()) {
          return { ok: false, error: 'Template id must be a non-empty string' };
        }
        if (!isPlainObject(patch)) {
          return { ok: false, error: 'Template patch must be an object' };
        }
        const items = loadAll();
        const idx = items.findIndex((item) => item.id === id);
        if (idx === -1) {
          return { ok: false, error: 'Template not found' };
        }
        const existing = items[idx];
        const merged = {
          name: patch.name !== undefined ? patch.name : existing.name,
          category: patch.category !== undefined ? patch.category : existing.category,
          description: patch.description !== undefined ? patch.description : existing.description,
          defaultFileName: patch.defaultFileName !== undefined ? patch.defaultFileName : existing.defaultFileName,
          content: patch.content !== undefined ? patch.content : existing.content,
          tags: patch.tags !== undefined ? patch.tags : existing.tags,
        };
        const checked = validateTemplate(merged);
        if (!checked.ok) {
          return { ok: false, error: checked.error };
        }
        const updated = {
          ...existing,
          ...checked.value,
          builtin: false,
          updatedAt: Date.now(),
        };
        items[idx] = updated;
        persistAll(items);
        return { ok: true, value: cloneItem(updated) };
      });
    },

    deleteCustom(id) {
      return run(() => {
        if (typeof id !== 'string' || !id.trim()) {
          return { ok: false, error: 'Template id must be a non-empty string' };
        }
        const items = loadAll();
        const idx = items.findIndex((item) => item.id === id);
        if (idx === -1) {
          return { ok: false, error: 'Template not found' };
        }
        items.splice(idx, 1);
        persistAll(items);
        return { ok: true, value: { id } };
      });
    },

    exportTemplate(id) {
      return run(() => {
        if (typeof id !== 'string' || !id.trim()) {
          return { ok: false, error: 'Template id must be a non-empty string' };
        }
        const item = loadAll().find((entry) => entry.id === id);
        if (!item) {
          return { ok: false, error: 'Template not found' };
        }
        const payload = {
          app: EXPORT_APP,
          type: EXPORT_TYPE,
          version: EXPORT_VERSION,
          exportedAt: new Date().toISOString(),
          template: {
            name: item.name,
            category: item.category,
            description: item.description,
            defaultFileName: item.defaultFileName,
            tags: item.tags.slice(),
            content: item.content,
          },
        };
        return {
          ok: true,
          value: payload,
          json: JSON.stringify(payload, null, 2),
        };
      });
    },

    importTemplate(rawJsonOrObj) {
      return run(() => {
        const extracted = parseImportSource(rawJsonOrObj);
        if (!extracted.ok) {
          return { ok: false, error: extracted.error };
        }
        const checked = validateTemplate(extracted.value);
        if (!checked.ok) {
          return { ok: false, error: checked.error };
        }
        const items = loadAll();
        if (items.length >= MAX_CUSTOM_TEMPLATES) {
          return { ok: false, error: `Template limit reached (max ${MAX_CUSTOM_TEMPLATES})` };
        }
        const uniqueName = disambiguateName(
          checked.value.name,
          items.map((item) => item.name),
        );
        const now = Date.now();
        const record = {
          id: generateId(),
          builtin: false,
          ...checked.value,
          name: uniqueName,
          workspace: wsTag,
          createdAt: now,
          updatedAt: now,
        };
        items.unshift(record);
        persistAll(items);
        return { ok: true, value: cloneItem(record) };
      });
    },
  };
}
