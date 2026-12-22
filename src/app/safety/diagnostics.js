export function redactSecrets(value) {
  return String(value)
    .replace(/(?:authorization|cookie)["']?\s*[:=]\s*[^\r\n]+/gi, '[REDACTED]')
    .replace(/(?:api[_-]?key|(?:access[_-]?|refresh[_-]?)?token|password|secret)["']?\s*[:=]\s*(?:bearer\s+)?(?:"(?:\\.|[^"\\\r\n])*"?|'(?:\\.|[^'\\\r\n])*'?|[^\s,&]+)/gi, '[REDACTED]')
    .replace(/\bbearer\s+\S+|sk-[\w-]{8,}|AIza[\w-]{20,}|gh[pousr]_\w{12,}/gi, '[REDACTED]');
}

export function installDiagnostics({ ipc, target = window, now = Date.now }) {
  const sent = [];
  async function capture(event) {
    try {
      const time = now();
      while (sent.length && time - sent[0] >= 60000) sent.shift();
      if (sent.length >= 30) return;
      sent.push(time);
      const error = event.type === 'error' ? event.error ?? event.message : event.reason;
      const message = error?.message ?? error;
      const detail = error?.stack ?? event.filename;
      await ipc.diagLog('error', 'window.' + event.type, redactSecrets(message).slice(0, 2048),
        detail ? redactSecrets(detail).slice(0, 2048) : null);
    } catch {
      // The rejection itself may contain credentials or an invalid toString.
      console.warn('Diagnostic capture failed');
    }
  }
  const types = ['error', 'unhandledrejection'];
  for (const type of types) target.addEventListener(type, capture);
  return () => { for (const type of types) target.removeEventListener(type, capture); };
}

export async function exportDiagnosticsReport({ ipc, ui, tr }) {
  const path = await ipc.pickExportPath('lame-diagnostics.txt', [{ name: tr('safety.logs'), extensions: ['txt'] }]);
  if (!path) return;
  const result = await ipc.diagExport(path);
  ui.toast(tr('safety.exported', { bytes: result.bytes }), {
    action: { label: tr('safety.reveal'), onClick: () =>
      ipc.revealInFolder(result.path, false).catch(error => ui.toast(ipc.describeError(error), { error: true })) },
  });
  return result;
}
