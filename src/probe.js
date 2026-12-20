import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { performance } from 'node:perf_hooks';
import { diagnosticEnv, runChild } from './child.js';
import { BUILTINS, DEFAULT_TIMEOUT_MS, cleanText, isBuiltin, newId, stripControls } from './common.js';

export function probeArgs(host, agentDir, paths) {
  return [host.cli, '--agent-dir', agentDir, '--offline', '--no-session', '--mode', 'rpc',
    '--no-extensions', '--no-skills', '--no-prompt-templates', '--no-themes', '--no-context-files',
    '--no-approve', '--provider', 'pi-bisect-probe', '--model', 'startup',
    ...paths.flatMap((path) => ['-e', path])];
}

function setupProfile(root) {
  const agentDir = join(root, 'agent');
  mkdirSync(agentDir, { mode: 0o700 });
  writeFileSync(join(agentDir, 'settings.json'), JSON.stringify({
    defaultProjectTrust: 'never', enableAnalytics: false, cacheWarming: 'off',
    defaultProvider: 'pi-bisect-probe', defaultModel: 'startup',
    retry: { enabled: false },
  }), { mode: 0o600 });
  writeFileSync(join(agentDir, 'models.json'), JSON.stringify({ providers: {
    'pi-bisect-probe': {
      baseUrl: 'http://127.0.0.1:9/v1', api: 'openai-completions', apiKey: 'diagnostic-placeholder',
      models: [{ id: 'startup', name: 'Startup probe', reasoning: false }],
    },
  } }), { mode: 0o600 });
  return agentDir;
}

function normalizeMessage(message, root) {
  return cleanText(message).replaceAll(root, '<probe-dir>')
    .replaceAll(root.replaceAll('\\', '/'), '<probe-dir>');
}

function issue(kind, message, root, path, event) {
  const normalized = normalizeMessage(message, root);
  const normalizedPath = path && normalizeMessage(path, root);
  const normalizedEvent = event && cleanText(event, 120);
  const scope = [kind, normalizedPath || '', normalizedEvent || '', normalized].join('\n');
  return { kind, message: normalized, signature: scope, ...(normalizedPath ? { path: normalizedPath } : {}),
    ...(normalizedEvent ? { event: normalizedEvent } : {}) };
}

function parseDiagnostics(stderr, root) {
  const issues = [];
  const warnings = [];
  for (const line of stripControls(stderr).split('\n')) {
    if (/^Error:\s+Failed to load extension\b/.test(line)) {
      issues.push(issue('extension-load', line.trim(), root));
    } else if (/^Error:\s+/.test(line)) {
      issues.push(issue('startup-error', line.trim(), root));
    } else if (/^Warning:\s+/.test(line)) {
      warnings.push(normalizeMessage(line.trim(), root));
    }
  }
  return { issues, warnings };
}

function dedupeIssues(issues) {
  return [...new Map(issues.map((entry) => [entry.signature, entry])).values()].slice(0, 50);
}

/** Load precisely the selected paths in the installed Pi CLI and await RPC readiness. */
export async function probe(candidates, options) {
  if (options.signal?.aborted) {
    return { status: 'cancelled', startupMs: null, elapsedMs: 0, exitCode: null, issues: [], warnings: [] };
  }
  const paths = candidates.map((candidate) => typeof candidate === 'string' ? candidate : candidate.path);
  for (const path of paths) {
    if (isBuiltin(path) && !BUILTINS.includes(path.slice('builtin:'.length))) throw new Error(`Unknown built-in extension: ${path}`);
  }
  const root = mkdtempSync(join(tmpdir(), 'pi-extension-bisect-'));
  try {
    const agentDir = setupProfile(root);
    const scratch = join(root, 'workspace');
    mkdirSync(scratch, { mode: 0o700 });
    const cwd = options.workspace === 'project' ? options.cwd : scratch;
    const requestId = newId();
    const readyRequest = JSON.stringify({ type: 'get_state', id: requestId }) + '\n';
    const eventIssues = [];
    let modalCount = 0;
    let ready = false;
    let startupMs = null;
    let invalidRecords = 0;
    let responseError;
    const started = performance.now();
    const result = await runChild(process.execPath, probeArgs(options.host, agentDir, paths), {
      cwd,
      env: diagnosticEnv(agentDir),
      signal: options.signal,
      timeoutMs: options.timeoutMs ?? DEFAULT_TIMEOUT_MS,
      input: readyRequest,
      onLine(line, io) {
        if (!line.trim()) return;
        let record;
        try { record = JSON.parse(line); } catch { invalidRecords++; return; }
        if (record?.type === 'extension_error') {
          eventIssues.push(issue('extension-hook', record.error || 'Extension event failed', root,
            typeof record.extensionPath === 'string' ? record.extensionPath : undefined,
            typeof record.event === 'string' ? record.event : undefined));
        }
        if (record?.type === 'extension_ui_request' && ['confirm', 'select', 'input', 'editor'].includes(record.method)) {
          modalCount++;
          // A diagnostic run never accepts permission prompts or supplies interactive input.
          io.send(JSON.stringify({ type: 'extension_ui_response', id: record.id,
            ...(record.method === 'confirm' ? { confirmed: false } : { cancelled: true }) }) + '\n');
        }
        if (record?.type === 'response' && record.id === requestId && record.command === 'get_state') {
          if (record.success === true) {
            ready = true;
            startupMs = Math.round(performance.now() - started);
          } else {
            responseError = record.error || 'get_state failed';
          }
          io.end();
        }
      },
    });
    const { issues, warnings } = parseDiagnostics(result.stderr, root);
    issues.push(...eventIssues);
    let status;
    const stage = ready ? 'shutdown' : 'startup';
    if (result.reason === 'aborted') {
      status = 'cancelled';
    } else if (result.reason === 'timeout' && !ready && modalCount > 0 && issues.length === 0) {
      issues.push(issue('startup-dialog', 'An extension opened a dialog before Pi RPC was ready.', root));
      status = 'inconclusive';
    } else if (result.reason === 'spawn-error' || result.reason === 'protocol-error') {
      issues.push(issue('infrastructure', result.error || result.reason, root));
      status = 'inconclusive';
    } else {
      if (result.reason === 'timeout') issues.push(issue(`timeout-${stage}`, `Pi ${stage} timed out`, root));
      if (result.reason === 'output-limit') issues.push(issue('output-limit', 'Pi exceeded the diagnostic output limit', root));
      if (responseError) issues.push(issue('rpc-error', responseError, root));
      if (result.code !== 0 && !result.reason && issues.length === 0) {
        const excerpt = normalizeMessage(result.stderr.trim(), root);
        issues.push(issue('process-exit', `Pi exited with ${result.code ?? result.signal ?? 'unknown status'}${excerpt ? `: ${excerpt}` : ''}`, root));
      }
      if (!ready && issues.length === 0) {
        issues.push(issue('no-ready', 'Pi exited before responding to get_state', root));
      }
      if (invalidRecords > 0 && !issues.length) {
        issues.push(issue('protocol-output', 'Pi emitted non-JSON records on RPC stdout', root));
      }
      status = issues.length > 0 ? 'fail' : 'pass';
    }
    return {
      status,
      startupMs,
      elapsedMs: result.elapsedMs,
      exitCode: result.code,
      signal: result.signal,
      issues: dedupeIssues(issues),
      warnings: [...new Set(warnings)].slice(0, 30),
      ...(modalCount ? { cancelledDialogs: modalCount } : {}),
      ...(status !== 'pass' && result.stderr.trim() ? { stderrExcerpt: normalizeMessage(result.stderr.trim().slice(-5000), root) } : {}),
      ...(result.reason ? { stopReason: result.reason } : {}),
    };
  } finally {
    try { rmSync(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 }); } catch {
      // A child may have left an OS-level file handle open. Each probe has an independent directory.
    }
  }
}

export function chooseTarget(result, match) {
  if (result.status !== 'fail') return null;
  if (match) {
    const value = cleanText(match, 1800);
    const target = { type: 'contains', value };
    return value && matchesTarget(result, target) ? target : null;
  }
  return result.issues.length ? { type: 'signature', value: result.issues[0].signature,
    description: result.issues[0].message } : null;
}

export function matchesTarget(result, target) {
  if (result.status !== 'fail' || !target) return false;
  if (target.type === 'signature') return result.issues.some((entry) => entry.signature === target.value);
  const query = target.value.toLowerCase();
  return result.issues.some((entry) => entry.message.toLowerCase().includes(query) || entry.kind.includes(query)) ||
    Boolean(result.stderrExcerpt?.toLowerCase().includes(query));
}
