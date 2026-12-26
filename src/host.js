import { createRequire } from 'node:module';
import { homedir } from 'node:os';
import { delimiter, dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { existsSync, realpathSync } from 'node:fs';
import semver from 'semver';
import { absolutePath, fileExists, isInside, readJson, readText } from './common.js';

const HOST_NAMES = ['@earendil-works/pi-coding-agent', '@mariozechner/pi-coding-agent'];
const require = createRequire(import.meta.url);

function fromRoot(path) {
  if (!path) return null;
  const root = absolutePath(path);
  try {
    const manifest = readJson(join(root, 'package.json'), 512 * 1024);
    if (!HOST_NAMES.includes(manifest.name) || !semver.valid(manifest.version)) return null;
    const bin = typeof manifest.bin === 'string' ? manifest.bin : manifest.bin?.pi;
    const entry = manifest.exports?.['.']?.import || manifest.main || 'dist/index.js';
    if (typeof bin !== 'string' || typeof entry !== 'string') return null;
    const cli = resolve(root, bin);
    const sdk = resolve(root, entry);
    if (!isInside(root, cli) || !isInside(root, sdk) || !fileExists(cli) || !fileExists(sdk)) return null;
    const configDir = manifest.piConfig?.configDir || '.pi';
    if (typeof configDir !== 'string' || !/^\.[a-zA-Z0-9_-]+$/.test(configDir)) return null;
    return { root, name: manifest.name, version: manifest.version, cli, sdk, configDir };
  } catch {
    return null;
  }
}

function walkUp(start) {
  if (!start) return null;
  let current = start;
  for (let i = 0; i < 8; i++) {
    const found = fromRoot(current);
    if (found) return found;
    const parent = dirname(current);
    if (parent === current) break;
    current = parent;
  }
  return null;
}

function managedInstall(root) {
  if (!root) return null;
  try {
    const version = readText(join(root, 'current-version'), 1024).trim();
    if (!semver.valid(version)) return null;
    for (const name of HOST_NAMES) {
      const found = fromRoot(join(root, 'releases', version, 'node_modules', name));
      if (found) return found;
    }
  } catch {
    // Other installation layouts are checked below.
  }
  return null;
}

export function findHost(explicitRoot) {
  const override = explicitRoot || process.env.PI_BISECT_PI_ROOT;
  if (override) {
    const host = fromRoot(override);
    if (!host) throw new Error(`Invalid Pi package root: ${override}`);
    return host;
  }
  const inheritedRoot = fromRoot(process.env.PI_PACKAGE_DIR);
  if (inheritedRoot) return inheritedRoot;

  for (const root of [process.env.PI_MANAGED_INSTALL_ROOT]) {
    const host = managedInstall(root);
    if (host) return host;
  }

  // A global npm bin can be a shell shim, a .cmd file, or a symlink into the package.
  for (const directory of (process.env.PATH || process.env.Path || '').split(delimiter).filter(Boolean)) {
    for (const name of HOST_NAMES) {
      for (const prefix of [join(directory, 'node_modules'), join(directory, '..', 'lib', 'node_modules')]) {
        const host = fromRoot(join(prefix, name));
        if (host) return host;
      }
    }
    for (const executable of ['pi', 'pi.cmd', 'pi.exe']) {
      const candidate = join(directory, executable);
      if (!existsSync(candidate)) continue;
      try {
        const host = walkUp(dirname(realpathSync(candidate))) || managedInstall(join(directory, '..', 'install'));
        if (host) return host;
      } catch {
        // A dangling executable is irrelevant to discovery.
      }
    }
  }

  for (const name of HOST_NAMES) {
    try {
      const host = walkUp(dirname(require.resolve(name)));
      if (host) return host;
    } catch {
      // Installing Pi as a dependency of this extension is unnecessary.
    }
  }
  const managed = managedInstall(join(homedir(), '.pi', 'agent', 'install'));
  if (managed) return managed;
  throw new Error('No harness adapter or Pi installation found. Specify --harness-adapter <file> or --pi-root <directory>.');
}

export async function loadSdk(host) {
  const sdk = await import(pathToFileURL(host.sdk).href);
  for (const name of ['DefaultPackageManager', 'SettingsManager', 'parseArgs', 'ProjectTrustStore', 'hasTrustRequiringProjectResources']) {
    if (typeof sdk[name] !== 'function') throw new Error(`Pi ${host.version} does not expose ${name}.`);
  }
  if (typeof sdk.SettingsManager.fromStorage !== 'function') {
    throw new Error(`Pi ${host.version} does not support read-only settings discovery.`);
  }
  return sdk;
}

export function defaultAgentDir(host) {
  return absolutePath(process.env.PI_CODING_AGENT_DIR || join(homedir(), host.configDir, 'agent'));
}

export function extensionEntryPath() {
  return fileURLToPath(new URL('./extension.js', import.meta.url));
}

export function resolveCliSource(source, cwd) {
  if (/^(npm:|git:|https?:\/\/|ssh:\/\/|builtin:|git@)/i.test(source)) return source;
  return absolutePath(source, cwd);
}
