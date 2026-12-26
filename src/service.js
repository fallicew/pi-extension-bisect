import { fileURLToPath } from 'node:url';
import { runChild, diagnosticEnv } from './child.js';
import { WORKER_MARKER, cleanText } from './common.js';
import { genericInventory } from './harness.js';

const worker = fileURLToPath(new URL('./worker.js', import.meta.url));

async function callWorker(request, options = {}) {
  const installing = request.action === 'install';
  const result = await runChild(process.execPath, [worker], {
    cwd: request.cwd,
    env: installing ? { ...process.env, PI_CODING_AGENT_DIR: request.agentDir, NO_COLOR: '1', GIT_TERMINAL_PROMPT: '0' }
      : diagnosticEnv(request.agentDir),
    input: JSON.stringify(request),
    timeoutMs: options.workerTimeoutMs ?? (installing ? 180_000 : 30_000),
    maxBytes: 8 * 1024 * 1024,
    signal: options.signal,
  });
  if (result.reason) throw new Error(`${installing ? 'Package installation' : 'Resource discovery'}: ${result.reason}${result.error ? ` (${result.error})` : ''}`);
  let payload;
  for (const line of result.stdout.split('\n').reverse()) {
    if (!line.trim()) continue;
    try {
      const value = JSON.parse(line);
      if (value.marker === WORKER_MARKER || value.marker === 'pi-bisect-worker-v1') { payload = value; break; }
    } catch {}
  }
  if (!payload?.ok || result.code !== 0) {
    throw new Error(payload?.error || cleanText(result.stderr) || `Pi worker exited with code ${result.code}`);
  }
  return payload.data;
}

export function inventory(request, options) {
  if (request.host?.kind === 'generic') return Promise.resolve(genericInventory(request));
  return callWorker({ ...request, action: 'inventory' }, options);
}

export function installExactPackage(request, source, scope, overrides, options) {
  if (request.host?.kind === 'generic') throw new Error('Package rollback is only available through the Pi integration.');
  return callWorker({ ...request, action: 'install', source, scope, overrides }, options);
}
