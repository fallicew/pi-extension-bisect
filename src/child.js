import { spawn } from 'node:child_process';
import { performance } from 'node:perf_hooks';
import { MAX_OUTPUT_BYTES, cleanText } from './common.js';

// Preserve the environment needed to launch executables without forwarding session
// identifiers, API-key variables, Node injection flags, or proxy credentials.
export function sanitizedEnv(extra = {}) {
  const allowed = /^(path|pathext|systemroot|systemdrive|windir|comspec|temp|tmp|tmpdir|home|userprofile|appdata|localappdata|programfiles(?:\(x86\))?|programdata|lang|language|lc_.*|user|username|logname|shel[l]|term|xdg_(?:config|cache|data|runtime)_.*|homedrive|homepath)$/i;
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => allowed.test(key)));
  return { ...env, GIT_TERMINAL_PROMPT: '0', NO_COLOR: '1', FORCE_COLOR: '0', ...extra };
}

export function diagnosticEnv(agentDir) {
  return sanitizedEnv({
    PI_CODING_AGENT_DIR: agentDir,
    PI_OFFLINE: '1',
    PI_SKIP_VERSION_CHECK: '1',
  });
}

function terminateTree(child) {
  if (!child.pid) return;
  if (process.platform === 'win32') {
    try {
      const killer = spawn('taskkill.exe', ['/PID', String(child.pid), '/T', '/F'], {
        stdio: 'ignore', windowsHide: true,
      });
      killer.on('error', () => {});
      killer.unref();
    } catch {
      // The direct child is handled below if taskkill is unavailable.
    }
    // Give taskkill time to enumerate descendants before the parent disappears.
    const fallback = setTimeout(() => {
      if (child.exitCode === null && child.signalCode === null) {
        try { child.kill('SIGKILL'); } catch {}
      }
    }, 600);
    fallback.unref();
  } else {
    try { process.kill(-child.pid, 'SIGKILL'); } catch {
      try { child.kill('SIGKILL'); } catch {}
    }
  }
}

/** A bounded, shell-free subprocess. onLine may process protocol records or write replies. */
export function runChild(command, args, options = {}) {
  const started = performance.now();
  if (options.signal?.aborted) {
    return Promise.resolve({ reason: 'aborted', code: null, signal: null, stdout: '', stderr: '', elapsedMs: 0 });
  }
  return new Promise((resolve) => {
    let child;
    try {
      child = spawn(command, args, {
        cwd: options.cwd,
        env: options.env,
        stdio: ['pipe', 'pipe', 'pipe'],
        shell: false,
        windowsHide: true,
        detached: process.platform !== 'win32',
      });
    } catch (error) {
      resolve({ reason: 'spawn-error', error: cleanText(error.message), code: null, signal: null, stdout: '', stderr: '', elapsedMs: 0 });
      return;
    }
    let stdout = '';
    let stderr = '';
    let pendingLine = '';
    let size = 0;
    let reason = null;
    let errorMessage;
    let finished = false;
    let forceTimer;
    const limit = options.maxBytes ?? MAX_OUTPUT_BYTES;
    const io = {
      send(text) {
        if (!child.stdin.destroyed && !child.stdin.writableEnded) child.stdin.write(text);
      },
      end() {
        if (!child.stdin.destroyed && !child.stdin.writableEnded) child.stdin.end();
      },
    };
    function finish(code, signal) {
      if (finished) return;
      finished = true;
      clearTimeout(timer);
      clearTimeout(forceTimer);
      options.signal?.removeEventListener('abort', abort);
      resolve({ reason, error: errorMessage, code, signal, stdout, stderr, elapsedMs: Math.round(performance.now() - started) });
    }
    function stop(why, message) {
      if (finished || reason) return;
      reason = why;
      errorMessage = message;
      terminateTree(child);
      forceTimer = setTimeout(() => {
        child.stdin.destroy();
        child.stdout.destroy();
        child.stderr.destroy();
        child.unref();
        finish(child.exitCode, child.signalCode);
      }, 2500);
    }
    const abort = () => stop('aborted');
    const timer = setTimeout(() => stop('timeout'), options.timeoutMs ?? 20_000);
    options.signal?.addEventListener('abort', abort, { once: true });
    child.stdin.on('error', () => {}); // A failed startup can close stdin before the first request.
    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    function append(chunk, stream) {
      if (finished || reason) return;
      size += Buffer.byteLength(chunk);
      if (size > limit) {
        stop('output-limit');
        return;
      }
      if (stream === 'stderr') {
        stderr += chunk;
        return;
      }
      stdout += chunk;
      if (!options.onLine) return;
      pendingLine += chunk;
      let newline;
      while ((newline = pendingLine.indexOf('\n')) !== -1) {
        const line = pendingLine.slice(0, newline).replace(/\r$/, '');
        pendingLine = pendingLine.slice(newline + 1);
        try {
          options.onLine(line, io);
        } catch (error) {
          stop('protocol-error', cleanText(error.message));
          return;
        }
      }
    }
    child.stdout.on('data', (chunk) => append(chunk, 'stdout'));
    child.stderr.on('data', (chunk) => append(chunk, 'stderr'));
    child.once('error', (error) => {
      reason ||= 'spawn-error';
      errorMessage = cleanText(error.message);
      finish(null, null);
    });
    child.once('close', (code, signal) => finish(code, signal));
    if (options.input !== undefined) io.send(options.input);
    if (options.closeInput || !options.onLine) io.end();
    if (options.signal?.aborted) abort();
  });
}
