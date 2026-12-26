import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { isAbsolute, join } from 'node:path';
import { BUILTINS, LEGACY_PACKAGE_NAME, PACKAGE_NAME, SCHEMA_VERSION, entryDigest, readJson } from './common.js';
import { publicCandidate, publicInventory } from './inventory.js';
import { matchesTarget, probe } from './probe.js';

const REPRO_KIND = `${PACKAGE_NAME}-repro`;

export function createArtifactDir(base, prefix) {
  mkdirSync(base, { recursive: true, mode: 0o700 });
  const timestamp = new Date().toISOString().replace(/[:.]/g, '-');
  return mkdtempSync(join(base, `${prefix}-${timestamp}-`));
}

export function writeJsonFile(path, value) {
  writeFileSync(path, JSON.stringify(value, null, 2) + '\n', { mode: 0o600, flag: 'wx' });
}

export function saveReport(request, inventory, candidates, data, options = {}) {
  const base = options.out || join(request.agentDir, 'extension-bisect', 'reports');
  const directory = createArtifactDir(base, data.kind);
  const reportPath = join(directory, 'report.json');
  const result = {
    schemaVersion: SCHEMA_VERSION,
    generatedAt: new Date().toISOString(),
    ...(request.host.kind === 'generic'
      ? { harness: {
          kind: 'generic', name: request.host.name, version: request.host.version,
          adapter: request.host.adapterPath, protocol: request.host.protocol, uiMode: request.host.uiMode,
        } }
      : { pi: { name: request.host.name, version: request.host.version, root: request.host.root } }),
    node: process.version,
    workspace: options.workspace || 'scratch',
    cwd: request.cwd,
    timeoutMs: options.timeoutMs,
    inventory: inventory ? publicInventory(inventory) : undefined,
    candidates: candidates.map(publicCandidate),
    ...data,
  };
  let reproPath;
  if (data.kind === 'bisect' && data.target && data.culpritIds.length) {
    reproPath = join(directory, 'repro.json');
    const selected = new Set(data.culpritIds);
    const reproduction = {
      schemaVersion: SCHEMA_VERSION,
      kind: REPRO_KIND,
      verified: data.verified,
      generatedAt: result.generatedAt,
      ...(result.harness ? { harness: result.harness } : { pi: result.pi }),
      node: result.node,
      workspace: result.workspace,
      cwd: request.cwd,
      timeoutMs: result.timeoutMs,
      target: data.target,
      candidates: candidates.filter((candidate) => selected.has(candidate.id)).map(publicCandidate),
    };
    writeJsonFile(reproPath, reproduction);
    result.reproduction = 'repro.json';
  }
  writeJsonFile(reportPath, result);
  return { reportPath, reproPath, report: result };
}

export function loadReproduction(path) {
  const data = readJson(path, 4 * 1024 * 1024);
  if (data.schemaVersion !== SCHEMA_VERSION || ![REPRO_KIND, `${LEGACY_PACKAGE_NAME}-repro`].includes(data.kind) ||
      !Array.isArray(data.candidates) || !data.candidates.length || data.candidates.length > 2048 ||
      !data.target || !['signature', 'contains'].includes(data.target.type) ||
      typeof data.target.value !== 'string' || !data.target.value || data.target.value.length > 8192 ||
      typeof data.cwd !== 'string' || !isAbsolute(data.cwd) || data.cwd.includes('\0') ||
      (data.timeoutMs !== undefined && (!Number.isSafeInteger(data.timeoutMs) || data.timeoutMs < 250 || data.timeoutMs > 300_000)) ||
      !['scratch', 'project'].includes(data.workspace)) {
    throw new Error('Invalid or unsupported reproduction file');
  }
  for (const candidate of data.candidates) {
    if (!candidate || typeof candidate.id !== 'string' || typeof candidate.path !== 'string' || !candidate.path ||
      candidate.path.includes('\0') ||
      !(BUILTINS.some((name) => candidate.path === `builtin:${name}`) || isAbsolute(candidate.path))) {
      throw new Error('A reproduction contains an invalid extension path');
    }
  }
  if (new Set(data.candidates.map((candidate) => candidate.id)).size !== data.candidates.length) {
    throw new Error('A reproduction contains duplicate extension IDs');
  }
  return data;
}

export async function replay(request, reproduction, options) {
  const candidates = reproduction.candidates;
  const drift = [];
  const recordedHost = reproduction.harness || reproduction.pi;
  if (recordedHost?.version !== request.host.version || (reproduction.harness && recordedHost?.name !== request.host.name)) {
    drift.push(`${request.host.kind === 'generic' ? 'Harness' : 'Pi'} version changed: ${recordedHost?.version || 'unknown'} → ${request.host.version}`);
  }
  if (reproduction.node && reproduction.node !== process.version) {
    drift.push(`Node version changed: ${reproduction.node} → ${process.version}`);
  }
  for (const candidate of candidates) {
    if (!candidate.path.startsWith('builtin:')) {
      const hash = entryDigest(candidate.path);
      if (!hash || !candidate.entryHash) drift.push(`Entry point could not be verified: ${candidate.label || candidate.id}`);
      else if (candidate.entryHash !== hash) drift.push(`Entry point changed: ${candidate.label || candidate.id}`);
    }
  }
  const result = await probe(candidates, {
    ...options,
    host: request.host,
    cwd: reproduction.cwd || request.cwd,
    workspace: options.workspace || reproduction.workspace,
    timeoutMs: options.timeoutMs ?? reproduction.timeoutMs,
  });
  return { kind: 'replay', status: result.status === 'cancelled' || result.status === 'inconclusive'
    ? result.status : matchesTarget(result, reproduction.target) ? 'reproduced' : 'not-reproduced',
  target: reproduction.target, drift, result };
}
