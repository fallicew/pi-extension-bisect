import lockfile from 'proper-lockfile';
import semver from 'semver';
import { existsSync, mkdirSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { basename, dirname, join, relative } from 'node:path';
import {
  LEGACY_PACKAGE_NAME, PACKAGE_NAME, SCHEMA_VERSION, absolutePath, assertRegularSettings, cleanText, digest, fileExists,
  isBuiltin, newId, parseObject, pathKey, readJson, readOptionalText,
} from './common.js';
import { findCandidate, npmPackageName, packageSource, settingsPaths } from './inventory.js';
import { inventory, installExactPackage } from './service.js';
import { createArtifactDir, writeJsonFile } from './reports.js';

const REPAIR_KIND = `${PACKAGE_NAME}-repair`;

function fieldState(data, key) {
  return Object.hasOwn(data, key) ? { present: true, value: data[key] } : { present: false };
}

function equal(left, right) {
  return JSON.stringify(left) === JSON.stringify(right);
}

function parseSettings(text, path) {
  return text === null ? {} : parseObject(text, path);
}

function updateField(text, path, field, state, removeEmptyFile = false) {
  const data = parseSettings(text, path);
  if (state.present) data[field] = state.value;
  else delete data[field];
  return removeEmptyFile && Object.keys(data).length === 0 ? null : JSON.stringify(data, null, 2) + '\n';
}

function snapshotsFor(discovery) {
  const result = {};
  for (const [scope, expected] of Object.entries(discovery.settings)) {
    assertRegularSettings(expected.path);
    const text = readOptionalText(expected.path);
    if (digest(text) !== expected.hash) throw new Error('Settings changed during discovery. Run the diagnostic again.');
    result[scope] = { ...expected, text, data: parseSettings(text, expected.path) };
  }
  return result;
}

function checkSnapshots(snapshots) {
  for (const snapshot of Object.values(snapshots)) {
    assertRegularSettings(snapshot.path);
    if (digest(readOptionalText(snapshot.path)) !== snapshot.hash) {
      throw new Error('Settings changed since the repair was prepared. Run the diagnostic again.');
    }
  }
}

function atomicWrite(path, text) {
  assertRegularSettings(path);
  if (text === null) { rmSync(path, { force: true }); return; }
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const mode = existsSync(path) ? statSync(path).mode & 0o777 : 0o600;
  const temporary = join(dirname(path), `.${basename(path)}.bisect-${newId()}.tmp`);
  try {
    writeFileSync(temporary, text, { flag: 'wx', mode });
    renameSync(temporary, path);
  } finally {
    rmSync(temporary, { force: true });
  }
}

async function withLocks(paths, operation) {
  const release = [];
  try {
    const unique = new Map(paths.map((path) => [pathKey(path), path]));
    for (const path of [...unique.values()].sort()) {
      assertRegularSettings(path);
      mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
      release.push(await lockfile.lock(path, {
        realpath: false,
        retries: { retries: 4, minTimeout: 50, maxTimeout: 200 },
      }));
    }
    return await operation();
  } finally {
    await Promise.allSettled(release.reverse().map((unlock) => unlock()));
  }
}

function finishPlan(request, discovery, snapshots, candidate, scope, field, value, extra = {}) {
  const snapshot = snapshots[scope];
  if (!snapshot) throw new Error('This extension has no writable settings scope.');
  const before = fieldState(snapshot.data, field);
  const after = { present: true, value };
  return {
    request: { ...request, projectTrusted: discovery.projectTrusted },
    snapshots, candidate, scope, field, before, after,
    path: snapshot.path,
    nextText: updateField(snapshot.text, snapshot.path, field, after),
    ...extra,
  };
}

function requirePackages(data) {
  if (!Array.isArray(data.packages)) throw new Error('The configured packages array is unavailable.');
  return [...data.packages];
}

function isLocalFilePackage(source, scope, request, candidate) {
  if (/^(npm:|git:|https?:\/\/|ssh:\/\/|git@)/i.test(source)) return false;
  const base = scope === 'user' ? request.agentDir : join(request.cwd, request.host.configDir);
  const path = absolutePath(source, base);
  return fileExists(path) && pathKey(path) === pathKey(candidate.path);
}

function disablePackage(request, candidate, data) {
  const packages = requirePackages(data);
  const matches = packages.map((entry, index) => packageSource(entry) === candidate.source ? index : -1).filter((index) => index >= 0);
  if (matches.length !== 1) throw new Error('The package declaration is missing or ambiguous.');
  const index = matches[0];
  const original = packages[index];
  if (isLocalFilePackage(candidate.source, candidate.scope, request, candidate)) {
    packages.splice(index, 1);
    return packages;
  }
  const entry = typeof original === 'string' ? { source: original } : { ...original };
  // Converting a string declaration into a filtered declaration must preserve the
  // manifest's existing resource visibility, including omitted resource types.
  if (typeof original === 'string' && candidate.packageRoot) {
    try {
      const manifest = readJson(join(candidate.packageRoot, 'package.json'));
      const types = ['extensions', 'skills', 'prompts', 'themes'];
      if (manifest.pi && types.some((type) => Object.hasOwn(manifest.pi, type))) {
        for (const type of types.slice(1)) if (!Object.hasOwn(manifest.pi, type)) entry[type] = [];
      }
    } catch {}
  }
  const pattern = candidate.packageRoot
    ? relative(candidate.packageRoot, candidate.path).replaceAll('\\', '/')
    : candidate.path.replaceAll('\\', '/');
  const previous = entry.extensions ?? [];
  if (!Array.isArray(previous)) throw new Error('Invalid package extension filters.');
  entry.extensions = [...previous, `-${pattern || candidate.path.replaceAll('\\', '/')}`];
  packages[index] = entry;
  return packages;
}

export async function planDisable(request, discovery, id, options = {}) {
  const candidate = findCandidate(discovery, id);
  if (!candidate.enabled) throw new Error('This extension is already disabled.');
  if (!['user', 'project'].includes(candidate.scope)) throw new Error('Remove this temporary -e source from the launch command.');
  const snapshots = snapshotsFor(discovery);
  const data = snapshots[candidate.scope]?.data;
  if (!data) throw new Error('The owning settings scope is unavailable.');
  const field = candidate.origin === 'package' ? 'packages' : 'extensions';
  let value;
  if (field === 'packages') value = disablePackage(request, candidate, data);
  else {
    const previous = data.extensions ?? [];
    if (!Array.isArray(previous)) throw new Error('Invalid extensions array.');
    const pattern = isBuiltin(candidate.path) ? candidate.path : candidate.path.replaceAll('\\', '/');
    value = [...previous, `-${pattern}`];
  }
  const plan = finishPlan(request, discovery, snapshots, candidate, candidate.scope, field, value, { action: 'disable' });
  const preview = await inventory({ ...plan.request, overrides: { [plan.scope]: plan.nextText } }, options);
  // Verify through Pi's own resolver that the edit disables exactly the requested entry.
  for (const type of ['extensions', 'skills', 'prompts', 'themes']) {
    const expected = discovery.resources[type].filter((path) => type !== 'extensions' || path !== pathKey(candidate.path));
    const actual = preview.resources[type];
    if (!equal(expected, actual)) {
      throw new Error(`Pi's resource resolver rejected this isolated change (${type}). Use pi config for this extension's configuration.`);
    }
  }
  return plan;
}

function managedNpmPath(request, scope, name) {
  const base = scope === 'user' ? request.agentDir : join(request.cwd, request.host.configDir);
  return join(base, 'npm', 'node_modules', ...name.split('/'));
}

export function planRollback(request, discovery, id, version) {
  if (!semver.valid(version) || semver.clean(version) !== version) throw new Error('Specify an exact npm version, for example 1.2.3.');
  const candidate = findCandidate(discovery, id);
  const npm = npmPackageName(candidate.source || '');
  if (!npm || candidate.origin !== 'package' || candidate.scope === 'temporary') {
    throw new Error('Version rollback is available for configured npm packages.');
  }
  const snapshots = snapshotsFor(discovery);
  const scope = Object.keys(snapshots).find((key) => candidate.packageRoot &&
    pathKey(managedNpmPath(request, key, npm.name)) === pathKey(candidate.packageRoot));
  if (!scope) throw new Error('This package is outside Pi managed npm storage.');
  const packageRoot = managedNpmPath(request, scope, npm.name);
  const manifest = readJson(join(packageRoot, 'package.json'));
  if (manifest.name !== npm.name || !semver.valid(manifest.version) || manifest.version !== candidate.version) {
    throw new Error('The installed package changed since discovery.');
  }
  if (manifest.version === version) throw new Error('The requested version is already installed.');
  const packages = requirePackages(snapshots[scope].data);
  const matches = packages.map((entry, index) => npmPackageName(packageSource(entry) || '')?.name === npm.name ? index : -1)
    .filter((index) => index >= 0);
  if (matches.length !== 1) throw new Error('The package declaration is missing or ambiguous.');
  const index = matches[0];
  const original = packages[index];
  if (typeof original === 'object' && original.autoload === false) throw new Error('Choose the package that owns the installed npm version.');
  const source = `npm:${npm.name}@${version}`;
  packages[index] = typeof original === 'string' ? source : { ...original, source };
  return finishPlan(request, discovery, snapshots, candidate, scope, 'packages', packages, {
    action: 'rollback', package: { name: npm.name, root: packageRoot, beforeVersion: manifest.version, afterVersion: version },
  });
}

export function describePlan(plan) {
  const lines = [`${plan.action === 'disable' ? 'Disable' : 'Install version of'} ${plan.candidate.label}`,
    `${plan.scope} settings: ${plan.path}`];
  if (plan.package) lines.push(`${plan.package.beforeVersion} → ${plan.package.afterVersion} (pinned npm version)`);
  lines.push('A local recovery record will be saved before applying the change.');
  return lines.join('\n');
}

function saveJournal(plan) {
  const directory = createArtifactDir(join(plan.request.agentDir, 'extension-bisect', 'repairs'), plan.action);
  const record = {
    schemaVersion: SCHEMA_VERSION,
    kind: REPAIR_KIND,
    action: plan.action,
    updatedAt: new Date().toISOString(),
    agentDir: plan.request.agentDir,
    cwd: plan.request.cwd,
    scope: plan.scope,
    field: plan.field,
    before: plan.before,
    after: plan.after,
    hadFile: plan.snapshots[plan.scope].text !== null,
    candidate: { id: plan.candidate.id, label: plan.candidate.label },
    ...(plan.package ? { package: plan.package } : {}),
  };
  const path = join(directory, 'repair.json');
  writeJsonFile(path, record);
  return path;
}

function currentVersion(pkg) {
  const text = readOptionalText(join(pkg.root, 'package.json'));
  if (text === null) return null;
  const manifest = parseObject(text, 'package manifest');
  if (manifest.name !== pkg.name || !semver.valid(manifest.version)) throw new Error('Unexpected installed package manifest.');
  return manifest.version;
}

async function installVersion(request, pkg, scope, version, overrides, options) {
  const result = await installExactPackage(request, `npm:${pkg.name}@${version}`, scope, overrides, options);
  if (result.name !== pkg.name || result.version !== version || pathKey(result.installedPath) !== pathKey(pkg.root) ||
      currentVersion(pkg) !== version) {
    throw new Error(`Pi did not install the expected version ${version} in the expected package directory.`);
  }
}

async function recoverVersion(plan, options) {
  try {
    // A failed install can leave partial files even when package.json still
    // reports the old version. Reinstall it through Pi's package manager.
    await installVersion(plan.request, plan.package, plan.scope, plan.package.beforeVersion, undefined,
      { ...options, signal: undefined });
    return 'Previous package version restored.';
  } catch (error) {
    return `Recovery needs attention: ${cleanText(error.message)}`;
  }
}

export async function applyPlan(plan, options = {}) {
  options.signal?.throwIfAborted();
  const lockPaths = Object.values(plan.snapshots).filter((snapshot) => snapshot.text !== null).map((snapshot) => snapshot.path);
  return withLocks([...lockPaths, plan.path], async () => {
    options.signal?.throwIfAborted();
    checkSnapshots(plan.snapshots);
    if (plan.package && currentVersion(plan.package) !== plan.package.beforeVersion) {
      throw new Error('The installed version changed. Prepare the version change again.');
    }
    const journal = saveJournal(plan);
    if (plan.action === 'disable') {
      atomicWrite(plan.path, plan.nextText);
      return { journal, action: plan.action };
    }
    try {
      // Both top-level versions are recorded for recovery. The package manager
      // may reconcile the package's dependency tree while installing a version.
      await installVersion(plan.request, plan.package, plan.scope, plan.package.afterVersion, undefined, options);
      options.signal?.throwIfAborted();
      checkSnapshots(plan.snapshots);
      atomicWrite(plan.path, plan.nextText);
    } catch (error) {
      const recovery = await recoverVersion(plan, options);
      throw new Error(`Version change failed: ${cleanText(error.message)}\n${recovery}\nRecovery record: ${journal}`);
    }
    return { journal, action: plan.action, version: plan.package.afterVersion };
  });
}

function validFieldState(state, field) {
  if (!state || typeof state.present !== 'boolean') return false;
  if (!state.present) return true;
  return Array.isArray(state.value) && state.value.every((entry) => typeof entry === 'string' ||
    (field === 'packages' && entry && typeof entry === 'object' && typeof entry.source === 'string'));
}

export function readRepairRecord(request, file) {
  const record = readJson(file, 8 * 1024 * 1024);
  if (record.schemaVersion !== SCHEMA_VERSION || ![REPAIR_KIND, `${LEGACY_PACKAGE_NAME}-repair`].includes(record.kind) ||
      !['disable', 'rollback'].includes(record.action) || !['user', 'project'].includes(record.scope) ||
      !['packages', 'extensions'].includes(record.field) || !validFieldState(record.before, record.field) ||
      !validFieldState(record.after, record.field) || typeof record.hadFile !== 'boolean' ||
      typeof record.agentDir !== 'string' || typeof record.cwd !== 'string' || pathKey(record.agentDir) !== pathKey(request.agentDir) ||
      (record.scope === 'project' && pathKey(record.cwd) !== pathKey(request.cwd))) {
    throw new Error('Invalid recovery record or settings scope does not match the current Pi profile.');
  }
  if (record.action === 'rollback') {
    const pkg = record.package;
    if (record.field !== 'packages' || !pkg || typeof pkg.name !== 'string' || typeof pkg.root !== 'string' ||
        npmPackageName(`npm:${pkg.name}`)?.name !== pkg.name ||
        !semver.valid(pkg.beforeVersion) || !semver.valid(pkg.afterVersion) ||
        pathKey(pkg.root) !== pathKey(managedNpmPath(request, record.scope, pkg.name))) {
      throw new Error('Invalid npm recovery record.');
    }
  }
  return record;
}

export async function undo(request, record, options = {}) {
  if (record.scope === 'project' && request.projectTrusted !== true) throw new Error('Project settings must be trusted to restore a local change.');
  const path = settingsPaths(request)[record.scope];
  const inspect = () => {
    assertRegularSettings(path);
    const text = readOptionalText(path);
    const state = fieldState(parseSettings(text, path), record.field);
    if (!equal(state, record.before) && !equal(state, record.after)) {
      throw new Error('The affected settings field has been edited since the repair. Review the recovery record manually.');
    }
    return { text, state };
  };
  options.signal?.throwIfAborted();
  await withLocks([path], async () => {
    options.signal?.throwIfAborted();
    const { text, state } = inspect();
    let priorVersion;
    let attemptedInstall = false;
    try {
      if (record.action === 'rollback') {
        priorVersion = currentVersion(record.package);
        if (priorVersion !== null && priorVersion !== record.package.beforeVersion && priorVersion !== record.package.afterVersion) {
          throw new Error(`The installed package now has a different version (${priorVersion}).`);
        }
        if (priorVersion !== record.package.beforeVersion) {
          attemptedInstall = true;
          await installVersion(request, record.package, record.scope, record.package.beforeVersion, undefined, options);
        }
      }
      if (equal(state, record.before)) return;
      const latest = inspect();
      atomicWrite(path, updateField(latest.text, path, record.field, record.before, !record.hadFile));
    } catch (error) {
      if (attemptedInstall && priorVersion) {
        try {
          await installVersion(request, record.package, record.scope, priorVersion, undefined, { ...options, signal: undefined });
        } catch (recoveryError) {
          throw new Error(`Restore failed: ${cleanText(error.message)}\nPackage recovery failed: ${cleanText(recoveryError.message)}\nKeep the recovery record and retry.`);
        }
      }
      throw error;
    }
  });
  return { action: 'undo', path };
}
