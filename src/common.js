import { createHash, randomUUID } from 'node:crypto';
import { existsSync, lstatSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, isAbsolute, relative, resolve, sep } from 'node:path';

export const PACKAGE_NAME = 'agent-harness-bisect';
export const LEGACY_PACKAGE_NAME = 'pi-extension-bisect';
export const WORKER_MARKER = `${PACKAGE_NAME}-worker-v1`;
export const SCHEMA_VERSION = 1;
export const BUILTINS = ['mcp', 'llama.cpp', 'codemode', 'tool-search'];
export const DEFAULT_TIMEOUT_MS = 20_000;
export const DEFAULT_MAX_RUNS = 120;
export const MAX_OUTPUT_BYTES = 1024 * 1024;
export const MAX_SETTINGS_BYTES = 8 * 1024 * 1024;

export function absolutePath(path, cwd = process.cwd()) {
  if (typeof path !== 'string' || !path.trim() || path.includes('\0')) {
    throw new Error('Expected a non-empty filesystem path');
  }
  const expanded = path === '~' || /^~[\\/]/.test(path)
    ? homedir() + path.slice(1)
    : path;
  return resolve(cwd, expanded);
}

export function isBuiltin(path) {
  return path.startsWith('builtin:');
}

export function pathKey(path) {
  if (isBuiltin(path)) return path;
  let canonical = resolve(path);
  try {
    canonical = realpathSync(canonical);
  } catch {
    // Missing paths must still have a stable identity.
  }
  return process.platform === 'win32' ? canonical.toLowerCase() : canonical;
}

export function isInside(root, path) {
  const rel = relative(root, path);
  return rel === '' || (rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel));
}

export function readText(path, maxBytes = MAX_SETTINGS_BYTES) {
  const stat = statSync(path);
  if (!stat.isFile() || stat.size > maxBytes) {
    throw new Error(`Expected a regular file of at most ${maxBytes} bytes: ${path}`);
  }
  const data = readFileSync(path, 'utf8');
  if (Buffer.byteLength(data) > maxBytes) throw new Error(`File exceeds size limit: ${path}`);
  return data;
}

export function readOptionalText(path) {
  try {
    return readText(path);
  } catch (error) {
    if (error.code === 'ENOENT') return null;
    throw error;
  }
}

export function parseObject(text, label = 'JSON') {
  const value = JSON.parse(text.replace(/^\uFEFF/, ''));
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error(`${label} must contain a JSON object`);
  }
  return value;
}

export function readJson(path, maxBytes) {
  return parseObject(readText(path, maxBytes), path);
}

export function digest(text) {
  return text === null ? null : createHash('sha256').update(text).digest('hex');
}

export function entryDigest(path) {
  if (isBuiltin(path)) return null;
  try {
    return digest(readText(path));
  } catch {
    return null;
  }
}

export function fileExists(path) {
  try {
    return statSync(path).isFile();
  } catch {
    return false;
  }
}

export function stripControls(text) {
  return String(text)
    .replace(/\x1b\][^\x07]*(?:\x07|\x1b\\)/g, '')
    .replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, '')
    .replace(/[\x00-\x08\x0b-\x1f\x7f-\x9f\u202a-\u202e\u2066-\u2069]/g, '');
}

// Diagnostic excerpts are local artifacts. Common credential formats are masked.
export function cleanText(value, max = 1800) {
  return stripControls(value)
    .replace(/\b(https?:\/\/)[^\s/@:]+:[^\s/@]+@/gi, '$1<redacted>@')
    .replace(/\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]+/gi, '$1 <redacted>')
    .replace(/\b(?:sk-[A-Za-z0-9_-]{10,}|gh[pousr]_[A-Za-z0-9_]{10,}|github_pat_[A-Za-z0-9_]{10,})\b/g, '<redacted>')
    .replace(/(["']?(?:api[-_ ]?key|access[-_ ]?token|refresh[-_ ]?token|token|password|secret|authorization)["']?\s*[:=]\s*)(?:"[^"\n]*"|'[^'\n]*'|[^\s,;}]+)/gi, '$1<redacted>')
    .slice(0, max);
}

export function newId() {
  return randomUUID();
}

export function assertRegularSettings(path) {
  try {
    const stat = lstatSync(path);
    if (!stat.isFile() || stat.isSymbolicLink()) throw new Error(`Settings file must be a regular file: ${path}`);
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
  }
  if (existsSync(dirname(path)) && !statSync(dirname(path)).isDirectory()) {
    throw new Error(`Invalid settings directory: ${dirname(path)}`);
  }
}

export function median(values) {
  if (!values.length) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const middle = Math.floor(sorted.length / 2);
  return Math.round(sorted.length % 2 ? sorted[middle] : (sorted[middle - 1] + sorted[middle]) / 2);
}

export function positiveInteger(value, name, min, max) {
  const number = Number(value);
  if (!Number.isSafeInteger(number) || number < min || number > max) {
    throw new Error(`${name} must be an integer between ${min} and ${max}`);
  }
  return number;
}
