import { execFileSync, spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
import { once } from 'node:events';

// Bind frontend invoke() to the production file, WAL, history and diagnostic
// implementations in a private temp directory, without launching a desktop.
export function startBackend() {
  const output = execFileSync('cargo', ['build', '--example', 'safety_browser', '--message-format=json'],
    { cwd: 'src-tauri', encoding: 'utf8', maxBuffer: 32 * 1024 * 1024 });
  const { executable } = output.trim().split('\n').map(line => JSON.parse(line))
    .find(item => item.target?.name === 'safety_browser' && item.executable);
  const proc = spawn(executable, [], { stdio: ['pipe', 'pipe', 'inherit'] });
  const closed = once(proc, 'close');
  const lines = createInterface({ input: proc.stdout })[Symbol.asyncIterator]();
  return {
    async invoke(cmd, args) {
      proc.stdin.write(JSON.stringify([cmd, args]) + '\n');
      const { value, done } = await lines.next();
      if (done) throw new Error('Backend terminated during ' + cmd);
      const result = JSON.parse(value);
      if ('Err' in result) throw new Error(result.Err);
      return result.Ok;
    },
    async close() {
      proc.stdin.end();
      const [code] = await closed;
      if (code !== 0) throw new Error('Backend exited ' + code);
    },
  };
}
