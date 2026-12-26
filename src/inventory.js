import { basename, dirname, join, relative } from 'node:path';
import { statSync } from 'node:fs';
import semver from 'semver';
import {
  BUILTINS, LEGACY_PACKAGE_NAME, PACKAGE_NAME, absolutePath, cleanText, digest, entryDigest, isBuiltin, pathKey,
  readJson, readOptionalText,
} from './common.js';
import { extensionEntryPath, resolveCliSource } from './host.js';

export function settingsPaths({ cwd, agentDir, host }) {
  return {
    user: join(agentDir, 'settings.json'),
    project: join(cwd, host.configDir, 'settings.json'),
  };
}

export function npmPackageName(source) {
  const match = /^npm:((?:@[a-z0-9][a-z0-9._-]*\/)?[a-z0-9][a-z0-9._-]*)(?:@(.+))?$/.exec(source);
  return match ? { name: match[1], spec: match[2] } : null;
}

export function packageSource(pkg) {
  return typeof pkg === 'string' ? pkg : pkg?.source;
}

function readManifest(root) {
  try {
    const manifest = readJson(join(root, 'package.json'), 1024 * 1024);
    return { root, manifest };
  } catch {
    return null;
  }
}

function findManifest(path, metadata) {
  if (metadata.packageRoot) return readManifest(metadata.packageRoot);
  let current = dirname(path);
  for (let depth = 0; depth < 6; depth++) {
    if (basename(current) === 'node_modules') break;
    const found = readManifest(current);
    if (found) return found;
    const parent = dirname(current);
    if (parent === current) break;
    current = parent;
  }
  return null;
}

export function compatibility(manifest, hostVersion, nodeVersion = process.version) {
  const checks = [];
  for (const name of ['@earendil-works/pi-coding-agent', '@mariozechner/pi-coding-agent']) {
    const range = manifest?.peerDependencies?.[name];
    if (typeof range === 'string') {
      checks.push({ target: name, range, installed: hostVersion,
        status: rangeStatus(hostVersion, range) });
    }
  }
  const engine = manifest?.engines?.node;
  if (typeof engine === 'string') {
    checks.push({ target: 'node', range: engine, installed: nodeVersion,
      status: rangeStatus(nodeVersion, engine) });
  }
  return {
    status: checks.some((check) => check.status === 'incompatible') ? 'incompatible'
      : checks.some((check) => check.target !== 'node' && check.status === 'compatible') &&
        checks.every((check) => check.status === 'compatible') ? 'compatible' : 'unknown',
    checks,
  };
}

function rangeStatus(version, range) {
  if (!semver.valid(version) || !semver.validRange(range)) return 'unknown';
  return semver.satisfies(version, range) ? 'compatible' : 'incompatible';
}

function toCandidate(resource, host) {
  const { path, metadata } = resource;
  const found = isBuiltin(path) ? null : findManifest(path, metadata);
  const manifest = found?.manifest;
  const packageName = typeof manifest?.name === 'string' ? manifest.name : undefined;
  const version = typeof manifest?.version === 'string' ? manifest.version : undefined;
  const entry = found ? relative(found.root, path).replaceAll('\\', '/') : basename(path);
  const label = isBuiltin(path) ? path : packageName && metadata.origin === 'package'
    ? `${packageName}${version ? `@${version}` : ''} / ${entry}` : `${metadata.scope}/${entry}`;
  return {
    id: `e-${digest(pathKey(path)).slice(0, 12)}`,
    path,
    label: cleanText(label, 240),
    enabled: resource.enabled,
    scope: metadata.scope,
    origin: metadata.origin,
    source: metadata.source,
    baseDir: metadata.baseDir,
    packageRoot: metadata.packageRoot || found?.root,
    packageName,
    version,
    entryHash: entryDigest(path),
    compatibility: isBuiltin(path) ? { status: 'compatible', checks: [] } : compatibility(manifest, host.version),
  };
}

function readSettingsSnapshot(paths, overrides = {}) {
  return Object.fromEntries(Object.entries(paths).map(([scope, path]) => {
    const text = Object.hasOwn(overrides, scope) ? overrides[scope] : readOptionalText(path);
    return [scope, { path, text, hash: digest(text) }];
  }));
}

function readOnlyManager(sdk, snapshots, trusted) {
  const manager = sdk.SettingsManager.fromStorage({
    withLock(scope, callback) {
      const snapshot = scope === 'global' ? snapshots.user : snapshots.project;
      const result = callback(snapshot?.text ?? undefined);
      if (result !== undefined) throw new Error('Diagnostic settings storage is read-only');
    },
  }, { projectTrusted: trusted });
  const errors = manager.drainErrors();
  if (errors.length) {
    throw new Error(errors.map((error) => `${error.scope} settings: ${cleanText(error.error.message)}`).join('\n'));
  }
  return manager;
}

export function resolveProjectTrust(sdk, request, snapshot) {
  if (request.projectTrusted !== undefined) return Boolean(request.projectTrusted);
  const saved = new sdk.ProjectTrustStore(request.agentDir).get(request.cwd);
  if (saved !== null && saved !== undefined) return saved;
  let defaults;
  try {
    defaults = JSON.parse((snapshot.text ?? '{}').replace(/^\uFEFF/, '')).defaultProjectTrust;
  } catch {
    // Settings parse failures are reported by readOnlyManager.
  }
  return defaults === 'always' || !sdk.hasTrustRequiringProjectResources(request.cwd);
}

function inventoryResources(configured, cli) {
  const combined = {};
  for (const type of ['extensions', 'skills', 'prompts', 'themes']) {
    const entries = [...(cli[type] || []).filter((entry) => entry.enabled), ...(configured[type] || [])];
    const seen = new Set();
    combined[type] = entries.filter((entry) => {
      const key = pathKey(entry.path);
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    });
  }
  return combined;
}

/** Resolve Pi resources using its own package manager. This runs in an offline worker. */
export async function discoverInventory(sdk, request) {
  const paths = settingsPaths(request);
  const userText = request.only ? null : Object.hasOwn(request.overrides ?? {}, 'user')
    ? request.overrides.user : readOptionalText(paths.user);
  const projectTrusted = request.only ? false : resolveProjectTrust(sdk, request, { text: userText });
  const snapshots = request.only ? {} : readSettingsSnapshot(projectTrusted ? paths : { user: paths.user }, {
    ...request.overrides, user: userText,
  });
  const manager = readOnlyManager(sdk, snapshots, projectTrusted);
  const packageManager = new sdk.DefaultPackageManager({
    cwd: request.cwd,
    agentDir: request.agentDir,
    settingsManager: manager,
    builtinExtensions: BUILTINS,
    commandOutput: 'capture',
  });
  const configured = request.only ? {} : await packageManager.resolve(async () => 'skip');
  const sources = (request.extensions || []).map((source) => resolveCliSource(source, request.cwd));
  const explicit = { extensions: [], skills: [], prompts: [], themes: [], installFailures: [] };
  const issues = [];
  for (const source of sources) {
    const resolved = await packageManager.resolveExtensionSources([source], { temporary: true });
    if (!resolved.extensions.some((entry) => entry.enabled)) {
      issues.push(`Explicit extension source resolved to no enabled entry points: ${cleanText(source)}`);
    }
    for (const type of ['extensions', 'skills', 'prompts', 'themes', 'installFailures']) {
      explicit[type].push(...(resolved[type] || []));
    }
  }
  const configuredPackages = [];
  if (!request.only) {
    const resolvedPackages = new Map();
    for (const type of ['extensions', 'skills', 'prompts', 'themes']) {
      for (const { metadata } of configured[type] || []) {
        if (metadata.packageRoot) {
          resolvedPackages.set(`${metadata.scope}:${metadata.source}`, metadata.packageRoot);
        }
      }
    }
    for (const pkg of packageManager.listConfiguredPackages()) {
      const installedPath = resolvedPackages.get(`${pkg.scope}:${pkg.source}`) || pkg.installedPath;
      const manifest = installedPath ? readManifest(installedPath)?.manifest : null;
      const npm = npmPackageName(pkg.source);
      const reported = {
        source: pkg.source, scope: pkg.scope, installedPath,
        version: manifest?.version,
      };
      configuredPackages.push(reported);
      if (!installedPath) {
        issues.push(`${pkg.scope}: ${cleanText(pkg.source)} is unavailable in the local package cache`);
      } else if (npm?.spec && semver.validRange(npm.spec) && semver.valid(manifest?.version) &&
        !semver.satisfies(manifest.version, npm.spec)) {
        issues.push(`${pkg.scope}: ${npm.name} installed at ${manifest.version}, requested ${npm.spec}`);
      }
    }
  }
  if (!request.only) {
    const scopes = [['user', manager.getGlobalSettings(), request.agentDir]];
    if (projectTrusted) scopes.push(['project', manager.getProjectSettings(), join(request.cwd, request.host.configDir)]);
    for (const [scope, settings, base] of scopes) {
      for (const entry of settings.extensions || []) {
        if (typeof entry !== 'string' || /^[!+-]/.test(entry) || isBuiltin(entry)) continue;
        const path = absolutePath(entry, base);
        try {
          const stat = statSync(path);
          if (stat.isDirectory() || stat.isFile()) continue;
        } catch {}
        issues.push(`${scope}: configured extension path is unavailable: ${cleanText(path)}`);
      }
    }
  }
  for (const failure of [...(configured.installFailures || []), ...(explicit.installFailures || [])]) {
    issues.push(`${cleanText(failure.source)}: ${cleanText(failure.message)}`);
  }

  const resources = inventoryResources(configured, explicit);
  resources.extensions = resources.extensions.filter((entry) => !request.noMcp || entry.path !== 'builtin:mcp');
  const candidates = resources.extensions
    .filter((entry) => pathKey(entry.path) !== pathKey(extensionEntryPath()))
    .map((entry) => toCandidate(entry, request.host))
    .filter((candidate) => ![PACKAGE_NAME, LEGACY_PACKAGE_NAME].includes(candidate.packageName) || !candidate.packageRoot ||
      pathKey(candidate.path) !== pathKey(join(candidate.packageRoot, 'src', 'extension.js')));
  return {
    cwd: request.cwd,
    agentDir: request.agentDir,
    host: request.host,
    projectTrusted,
    candidates,
    issues: [...new Set(issues)],
    configuredPackages,
    settings: Object.fromEntries(Object.entries(snapshots).map(([scope, snapshot]) => [scope, {
      path: snapshot.path, hash: snapshot.hash,
    }])),
    resources: Object.fromEntries(Object.entries(resources).map(([type, entries]) => [type,
      entries.filter((entry) => entry.enabled).map((entry) => pathKey(entry.path))])),
  };
}

export function publicCandidate(candidate) {
  const { source, baseDir, packageRoot, ...data } = candidate;
  return { ...data, ...(source ? { source: cleanText(source) } : {}) };
}

export function publicInventory(inventory) {
  const { configuredPackages, candidates, resources, settings, ...rest } = inventory;
  return {
    ...rest,
    candidates: candidates.map(publicCandidate),
    configuredPackages: configuredPackages.map((pkg) => ({ ...pkg, source: cleanText(pkg.source) })),
  };
}

export function selectCandidates(inventory, ids = []) {
  const enabled = inventory.candidates.filter((candidate) => candidate.enabled);
  if (!ids.length) return enabled;
  const requested = new Set(ids);
  const selected = enabled.filter((candidate) => requested.has(candidate.id));
  if (selected.length !== requested.size) {
    const known = new Set(selected.map((candidate) => candidate.id));
    throw new Error(`Unknown or disabled plugin IDs: ${[...requested].filter((id) => !known.has(id)).join(', ')}`);
  }
  return selected;
}

export function findCandidate(inventory, id) {
  const candidate = inventory.candidates.find((entry) => entry.id === id);
  if (!candidate) throw new Error(`Extension ${id} not found. Run list first.`);
  return candidate;
}

/** Used by the version-install worker with an explicitly authorized npm operation. */
export async function installPackage(sdk, request) {
  const snapshots = readSettingsSnapshot(request.projectTrusted ? settingsPaths(request) : {
    user: settingsPaths(request).user,
  }, request.overrides || {});
  const settingsManager = readOnlyManager(sdk, snapshots, request.projectTrusted);
  const manager = new sdk.DefaultPackageManager({
    cwd: request.cwd, agentDir: request.agentDir, settingsManager, commandOutput: 'capture',
  });
  await manager.install(request.source, { local: request.scope === 'project' });
  const installedPath = manager.getInstalledPath(request.source, request.scope);
  const manifest = installedPath && readManifest(installedPath)?.manifest;
  if (!installedPath || !manifest) throw new Error('Pi did not produce an installed package manifest');
  return { installedPath, name: manifest.name, version: manifest.version };
}
