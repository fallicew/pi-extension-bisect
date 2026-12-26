import { basename, dirname, isAbsolute, resolve } from 'node:path';
import { homedir } from 'node:os';
import { existsSync, statSync } from 'node:fs';
import { absolutePath, cleanText, digest, entryDigest, pathKey, readJson } from './common.js';

export const GENERIC_PLUGIN_ENV = 'AGENT_HARNESS_PLUGINS_JSON';
export const GENERIC_PROBE_ENV = 'AGENT_HARNESS_PROBE';
export const GENERIC_PROJECT_CWD_ENV = 'AGENT_HARNESS_PROJECT_CWD';
export const GENERIC_WORKSPACE_ENV = 'AGENT_HARNESS_WORKSPACE';
export const GENERIC_WORKSPACE_DIR_ENV = 'AGENT_HARNESS_WORKSPACE_DIR';
export const GENERIC_PROFILE_DIR_ENV = 'AGENT_HARNESS_PROFILE_DIR';
export const GENERIC_UI_MODE_ENV = 'AGENT_HARNESS_UI_MODE';

function stringArray(value, name) {
  if (value === undefined) return [];
  if (!Array.isArray(value) || value.some((entry) => typeof entry !== 'string')) {
    throw new Error(`${name} must be an array of strings.`);
  }
  return value;
}

function stringMap(value, name) {
  if (value === undefined) return {};
  if (!value || typeof value !== 'object' || Array.isArray(value) ||
      Object.values(value).some((entry) => typeof entry !== 'string')) {
    throw new Error(`${name} must be an object containing string values.`);
  }
  return value;
}

/**
 * Load a harness-neutral startup probe descriptor.
 *
 * The probe command receives the selected plugin paths in
 * AGENT_HARNESS_PLUGINS_JSON. A successful probe exits with a configured
 * success code and, in JSONL mode, reports readiness without any issues.
 */
export function loadHarnessAdapter(file, cwd = process.cwd()) {
  const path = absolutePath(file, cwd);
  const data = readJson(path, 1024 * 1024);
  if (data.schemaVersion !== 1 || typeof data.name !== 'string' || !data.name.trim() ||
      typeof data.command !== 'string' || !data.command.trim()) {
    throw new Error('Invalid harness adapter. Expected schemaVersion, name, and command.');
  }
  const args = stringArray(data.args, 'Harness adapter args');
  const env = stringMap(data.env, 'Harness adapter env');
  const plugins = stringArray(data.plugins, 'Harness adapter plugins')
    .map((entry) => absolutePath(entry, dirname(path)));
  const protocol = data.protocol ?? 'exit-code';
  const uiMode = data.uiMode ?? 'headless';
  const profileMode = data.profileMode ?? 'isolated';
  if (!['exit-code', 'jsonl'].includes(protocol)) throw new Error('Harness adapter protocol must be exit-code or jsonl.');
  if (!['tui', 'gui', 'headless'].includes(uiMode)) throw new Error('Harness adapter uiMode must be tui, gui, or headless.');
  if (!['isolated', 'inherit'].includes(profileMode)) throw new Error('Harness adapter profileMode must be isolated or inherit.');
  const successCodes = data.successCodes === undefined ? [0] : data.successCodes;
  if (!Array.isArray(successCodes) || !successCodes.length ||
      successCodes.some((code) => !Number.isSafeInteger(code) || code < 0 || code > 255)) {
    throw new Error('Harness adapter successCodes must contain process exit codes.');
  }
  const command = isAbsolute(data.command) ? data.command : data.command.includes('/') || data.command.includes('\\')
    ? resolve(dirname(path), data.command) : data.command;
  return {
    kind: 'generic',
    root: dirname(path),
    adapterPath: path,
    name: cleanText(data.name.trim(), 160),
    version: typeof data.version === 'string' && data.version.trim() ? cleanText(data.version.trim(), 80) : 'unknown',
    command,
    args,
    env,
    plugins,
    protocol,
    uiMode,
    profileMode,
    successCodes: [...new Set(successCodes)],
    configDir: '.agent-harness',
  };
}

export function defaultGenericAgentDir() {
  return resolve(homedir(), '.agent-harness');
}

export function findHarnessAdapter(cwd = process.cwd(), explicitFile) {
  const candidates = [
    explicitFile,
    process.env.AGENT_HARNESS_ADAPTER,
    resolve(cwd, '.agent-harness.json'),
    resolve(cwd, '.agent-harness', 'extension-bisect.json'),
    resolve(homedir(), '.agent-harness', 'extension-bisect.json'),
  ].filter(Boolean);
  for (const candidate of candidates) {
    const path = absolutePath(candidate, cwd);
    if (existsSync(path)) return loadHarnessAdapter(path, cwd);
    if (candidate === explicitFile || candidate === process.env.AGENT_HARNESS_ADAPTER) {
      throw new Error(`Harness adapter not found: ${path}`);
    }
  }
  return null;
}

export function genericInventory(request) {
  const sources = request.extensions?.length ? request.extensions : request.host.plugins || [];
  if (!sources.length) {
    throw new Error('No plugins were discovered for this harness. Add a plugins array to the adapter or pass -e plugin paths.');
  }
  const candidates = sources.map((source) => {
    const path = absolutePath(source, request.cwd);
    let stat;
    try { stat = statSync(path); } catch {
      return { missing: true, path };
    }
    if (!stat.isFile() && !stat.isDirectory()) return { missing: true, path };
    return {
      id: `e-${digest(pathKey(path)).slice(0, 12)}`,
      path,
      label: basename(path),
      enabled: true,
      scope: 'temporary',
      origin: 'explicit',
      source: path,
      entryHash: stat.isFile() ? entryDigest(path) : undefined,
      compatibility: { status: 'unknown', checks: [] },
    };
  });
  const missing = candidates.filter((entry) => entry.missing);
  const present = candidates.filter((entry) => !entry.missing);
  return {
    cwd: request.cwd,
    agentDir: request.agentDir,
    host: {
      kind: 'generic',
      name: request.host.name,
      version: request.host.version,
      adapterPath: request.host.adapterPath,
      protocol: request.host.protocol,
      uiMode: request.host.uiMode,
      profileMode: request.host.profileMode,
    },
    projectTrusted: false,
    candidates: present,
    issues: missing.map((entry) => `Configured plugin path is unavailable: ${cleanText(entry.path)}`),
    configuredPackages: [],
    settings: {},
    resources: { extensions: present.map((entry) => entry.path), skills: [], prompts: [], themes: [] },
  };
}
