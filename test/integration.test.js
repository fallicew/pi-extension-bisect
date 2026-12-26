import assert from 'node:assert/strict';
import test from 'node:test';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { findHost, extensionEntryPath } from '../src/host.js';
import { inventory } from '../src/service.js';
import { probe, probeArgs } from '../src/probe.js';
import { runDiagnostic, runReplay } from '../src/app.js';
import { planDisable, planRollback, applyPlan, readRepairRecord, undo } from '../src/repair.js';
import { diagnosticEnv, runChild } from '../src/child.js';
import { pathKey, readJson } from '../src/common.js';

const here = dirname(fileURLToPath(import.meta.url));
const fixture = (name) => join(here, 'fixtures', `${name}.ts`);
let host;
try { host = findHost(); } catch {}
const requireHost = { skip: host ? false : 'Installed Pi not found. Set PI_BISECT_PI_ROOT.' };

function testProfile(t) {
  const root = mkdtempSync(join(tmpdir(), 'pi-bisect-integration-'));
  t.after(() => rmSync(root, { recursive: true, force: true, maxRetries: 3 }));
  const cwd = join(root, 'workspace');
  const agentDir = join(root, 'agent');
  mkdirSync(cwd);
  mkdirSync(agentDir);
  return { root, request: { host, cwd, agentDir, projectTrusted: true }, out: join(root, 'reports') };
}

function writeJson(path, value) {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, JSON.stringify(value, null, 2));
}

function installFixturePackage(request, name, version = '2.0.0', scope = 'user') {
  const base = scope === 'user' ? request.agentDir : join(request.cwd, host.configDir);
  const root = join(base, 'npm', 'node_modules', ...name.split('/'));
  writeJson(join(root, 'package.json'), {
    name, version, type: 'module', pi: { extensions: ['extensions/a.ts', 'extensions/b.ts'], skills: ['skills'] },
    peerDependencies: { '@earendil-works/pi-coding-agent': '^0.80.0' },
  });
  mkdirSync(join(root, 'extensions'), { recursive: true });
  cpSync(fixture('conflict-a'), join(root, 'extensions', 'a.ts'));
  cpSync(fixture('conflict-b'), join(root, 'extensions', 'b.ts'));
  mkdirSync(join(root, 'skills', 'fixture'), { recursive: true });
  writeFileSync(join(root, 'skills', 'fixture', 'SKILL.md'), '---\nname: fixture\ndescription: A fixture skill\n---\n');
  mkdirSync(join(root, 'prompts'), { recursive: true });
  writeFileSync(join(root, 'prompts', 'ignored.md'), 'The manifest does not declare this prompt.');
  return root;
}

test('loads real Pi and catches a factory error, lifecycle error, flag conflict, and timeout', requireHost, async () => {
  const options = { host, timeoutMs: 8000 };
  assert.equal((await probe([], options)).status, 'pass');
  assert.equal((await probe([fixture('conflict-a')], options)).status, 'pass');
  const collision = await probe([fixture('conflict-a'), fixture('conflict-b')], options);
  assert.equal(collision.status, 'fail');
  assert.match(collision.issues[0].message, /conflicts with|conflict/i);
  const broken = await probe([fixture('broken')], options);
  assert.equal(broken.status, 'fail');
  assert.match(broken.issues[0].message, /fixture-factory-failure/);
  const event = await probe([fixture('hook')], options);
  assert.equal(event.status, 'fail');
  assert.equal(event.issues[0].event, 'session_start');
  const hung = await probe([fixture('hang')], { host, timeoutMs: 1200 });
  assert.equal(hung.stopReason, 'timeout');
  assert.ok(hung.issues.some((issue) => issue.kind === 'timeout-startup'));
});

test('discovers scoped resources, honors trust and filters, and ignores the diagnostic extension', requireHost, async (t) => {
  const { request } = testProfile(t);
  const local = join(request.agentDir, 'extensions', 'local.ts');
  const settings = join(request.agentDir, 'settings.json');
  mkdirSync(dirname(local), { recursive: true });
  cpSync(fixture('slow'), local);
  const pkgRoot = installFixturePackage(request, '@example/conflict');
  writeJson(settings, { packages: ['npm:@example/conflict'], extensions: ['-extensions/local.ts'] });
  writeJson(join(request.cwd, host.configDir, 'settings.json'), { extensions: [fixture('hook')] });
  const before = readFileSync(settings, 'utf8');
  const actual = await inventory({ ...request, extensions: [extensionEntryPath()] });
  assert.equal(actual.candidates.filter((entry) => entry.scope === 'project' && entry.path === fixture('hook')).length, 1);
  assert.equal(actual.candidates.find((entry) => pathKey(entry.path) === pathKey(local)).enabled, false);
  assert.equal(actual.candidates.find((entry) => entry.packageRoot === pkgRoot).compatibility.status, 'incompatible');
  assert.ok(actual.candidates.every((entry) => pathKey(entry.path) !== pathKey(extensionEntryPath())));
  assert.equal(readFileSync(settings, 'utf8'), before);
  const untrusted = await inventory({ ...request, projectTrusted: false });
  assert.ok(untrusted.candidates.every((entry) => entry.scope !== 'project'));
  const only = await inventory({ ...request, only: true, extensions: [fixture('slow')] });
  assert.equal(only.candidates.length, 1);
  const missing = await inventory({ ...request, only: true, extensions: [join(request.cwd, 'missing.ts')] });
  assert.ok(missing.issues.length);
});

test('generates a minimal repro for a real two-extension conflict and replays it', requireHost, async (t) => {
  const { request, out } = testProfile(t);
  const explicit = { ...request, only: true, extensions: [fixture('slow'), fixture('conflict-a'), fixture('conflict-b')] };
  const saved = await runDiagnostic('run', explicit, [], { out, repeats: 2, timeoutMs: 10000 });
  assert.equal(saved.report.status, 'isolated');
  assert.equal(saved.report.culpritIds.length, 2);
  assert.ok(saved.report.alternatives.every((entry) => entry.status === 'pass'));
  assert.ok(existsSync(saved.reportPath));
  assert.ok(existsSync(saved.reproPath));
  const reproduced = await runReplay(request, saved.reproPath, { out });
  assert.equal(reproduced.report.status, 'reproduced');
  assert.deepEqual(reproduced.report.drift, []);
});

test('profiles a deliberately slow extension and handles a separate broken one', requireHost, async (t) => {
  const { request, out } = testProfile(t);
  const saved = await runDiagnostic('profile', { ...request, only: true, extensions: [fixture('slow'), fixture('broken')] }, [],
    { out, repeats: 3, timeoutMs: 10000 });
  const slow = saved.report.candidates.find((entry) => entry.path === fixture('slow'));
  const broken = saved.report.candidates.find((entry) => entry.path === fixture('broken'));
  const slowRow = saved.report.rows.find((row) => row.id === slow.id);
  assert.equal(saved.report.status, 'complete');
  assert.ok(slowRow.deltaMs > 75, `Expected a measurable delay, received ${slowRow.deltaMs}`);
  assert.equal(saved.report.rows.find((row) => row.id === broken.id).status, 'fail');
});

test('disables one entry of a multi-extension npm package and preserves its other resources', requireHost, async (t) => {
  const { request } = testProfile(t);
  const pkgRoot = installFixturePackage(request, 'fixture-package');
  const settings = join(request.agentDir, 'settings.json');
  writeJson(settings, { packages: ['npm:fixture-package'], theme: 'dark' });
  const discovery = await inventory(request);
  const candidate = discovery.candidates.find((entry) => entry.path === join(pkgRoot, 'extensions', 'b.ts'));
  const plan = await planDisable(request, discovery, candidate.id);
  const result = await applyPlan(plan);
  const after = await inventory(request);
  assert.equal(after.candidates.find((entry) => entry.id === candidate.id).enabled, false);
  assert.equal(after.candidates.find((entry) => entry.path === join(pkgRoot, 'extensions', 'a.ts')).enabled, true);
  assert.deepEqual(after.resources.skills, discovery.resources.skills);
  assert.deepEqual(after.resources.prompts, discovery.resources.prompts);
  const modified = readJson(settings);
  assert.equal(modified.theme, 'dark');
  modified.theme = 'light';
  writeJson(settings, modified);
  const record = readRepairRecord(request, result.journal);
  assert.equal(record.kind, 'agent-harness-bisect-repair');
  const legacy = join(request.agentDir, 'legacy-repair.json');
  writeJson(legacy, { ...record, kind: 'pi-extension-bisect-repair' });
  await undo(request, readRepairRecord(request, legacy));
  assert.deepEqual(readJson(settings), { packages: ['npm:fixture-package'], theme: 'light' });
  assert.equal((await inventory(request)).candidates.find((entry) => entry.id === candidate.id).enabled, true);
});

test('supports project-local disable, undo, and stale-plan rejection', requireHost, async (t) => {
  const { request } = testProfile(t);
  const dir = join(request.cwd, host.configDir, 'extensions');
  mkdirSync(dir, { recursive: true });
  cpSync(fixture('broken'), join(dir, 'broken.ts'));
  const settings = join(request.cwd, host.configDir, 'settings.json');
  const discovery = await inventory(request);
  const candidate = discovery.candidates.find((entry) => entry.path === join(dir, 'broken.ts'));
  const plan = await planDisable(request, discovery, candidate.id);
  const fix = await applyPlan(plan);
  assert.equal((await inventory(request)).candidates.find((entry) => entry.id === candidate.id).enabled, false);
  await undo(request, readRepairRecord(request, fix.journal));
  assert.equal(existsSync(settings), false);
  const stale = await planDisable(request, await inventory(request), candidate.id);
  writeJson(settings, { theme: 'dark' });
  await assert.rejects(applyPlan(stale), /Settings changed/);
  assert.deepEqual(readJson(settings), { theme: 'dark' });
});

test('rolls back an npm package and restores its previous version and filter', requireHost, async (t) => {
  const { request } = testProfile(t);
  const pkgRoot = installFixturePackage(request, 'fixture-package');
  const settings = join(request.agentDir, 'settings.json');
  const initial = {
    packages: [{ source: 'npm:fixture-package@2.0.0', extensions: ['-extensions/b.ts'] }],
    npmCommand: [process.execPath, join(here, 'fixtures', 'installer.js')],
    theme: 'dark',
  };
  writeJson(settings, initial);
  const discovery = await inventory(request);
  const candidate = discovery.candidates.find((entry) => entry.path === join(pkgRoot, 'extensions', 'a.ts'));
  const plan = planRollback(request, discovery, candidate.id, '1.0.0');
  assert.equal(readJson(join(pkgRoot, 'package.json')).version, '2.0.0');
  assert.deepEqual(readJson(settings), initial);
  const fix = await applyPlan(plan);
  assert.equal(fix.version, '1.0.0');
  assert.equal(readJson(join(pkgRoot, 'package.json')).version, '1.0.0');
  assert.deepEqual(readJson(settings).packages, [{ source: 'npm:fixture-package@1.0.0', extensions: ['-extensions/b.ts'] }]);
  assert.equal((await inventory(request)).candidates.find((entry) => entry.path === join(pkgRoot, 'extensions', 'b.ts')).enabled, false);
  await undo(request, readRepairRecord(request, fix.journal));
  assert.equal(readJson(join(pkgRoot, 'package.json')).version, '2.0.0');
  assert.deepEqual(readJson(settings), initial);
});

test('recovers the old npm version after a partial installation failure', requireHost, async (t) => {
  const { request } = testProfile(t);
  const pkgRoot = installFixturePackage(request, 'fixture-package');
  const settings = join(request.agentDir, 'settings.json');
  const initial = {
    packages: ['npm:fixture-package@2.0.0'],
    npmCommand: [process.execPath, join(here, 'fixtures', 'installer.js')],
  };
  writeJson(settings, initial);
  const discovery = await inventory(request);
  const candidate = discovery.candidates.find((entry) => entry.path === join(pkgRoot, 'extensions', 'a.ts'));
  const plan = planRollback(request, discovery, candidate.id, '0.9.0');
  await assert.rejects(applyPlan(plan), /Previous package version restored/);
  assert.equal(readJson(join(pkgRoot, 'package.json')).version, '2.0.0');
  assert.deepEqual(readJson(settings), initial);
  assert.equal(existsSync(join(pkgRoot, 'extensions', 'a.ts')), true);
});

test('registers and handles both the new Pi slash command and its legacy alias via RPC', requireHost, async (t) => {
  const { request } = testProfile(t);
  writeJson(join(request.agentDir, 'settings.json'), { defaultProvider: 'pi-bisect-probe', defaultModel: 'startup' });
  writeJson(join(request.agentDir, 'models.json'), { providers: { 'pi-bisect-probe': {
    baseUrl: 'http://127.0.0.1:9/v1', api: 'openai-completions', apiKey: 'fixture', models: [{ id: 'startup' }],
  } } });
  const notifications = [];
  const names = ['agent-harness-bisect', 'extension-bisect'];
  const handled = [];
  let registered = [];
  const result = await runChild(process.execPath, probeArgs(host, request.agentDir, [extensionEntryPath()]), {
    cwd: request.cwd, env: diagnosticEnv(request.agentDir), timeoutMs: 15000,
    input: JSON.stringify({ type: 'get_commands', id: 'commands' }) + '\n',
    onLine(line, io) {
      if (!line.startsWith('{')) return;
      const record = JSON.parse(line);
      if (record.type === 'extension_ui_request' && record.method === 'notify') notifications.push(record.message);
      if (record.type !== 'response') return;
      if (record.id === 'commands') {
        registered = record.data.commands.filter(({ source }) => source === 'extension').map(({ name }) => name);
        if (!names.every((name) => registered.includes(name))) return io.end();
        io.send(JSON.stringify({ type: 'prompt', id: 'primary', message: '/agent-harness-bisect list --only' }) + '\n');
      } else if (record.id === 'primary') {
        handled.push(record.data?.disposition);
        io.send(JSON.stringify({ type: 'prompt', id: 'legacy', message: '/extension-bisect help' }) + '\n');
      } else if (record.id === 'legacy') {
        handled.push(record.data?.disposition);
        io.end();
      }
    },
  });
  assert.equal(result.code, 0, result.stderr);
  for (const name of names) assert.ok(registered.includes(name), `Missing /${name}`);
  assert.deepEqual(handled, ['handled', 'handled']);
  assert.ok(notifications.some((message) => message.includes('/agent-harness-bisect run')));
  assert.ok(notifications.some((message) => /enabled \/ .* entries/.test(message)), JSON.stringify(notifications));
});
