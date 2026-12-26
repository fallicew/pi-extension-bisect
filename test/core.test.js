import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { bisect } from '../src/bisect.js';
import { diagnose } from '../src/diagnostics.js';
import { compatibility, npmPackageName, selectCandidates } from '../src/inventory.js';
import { PACKAGE_NAME, cleanText, median, readJson } from '../src/common.js';
import { helpText, parseCommand, splitCommand } from '../src/commands.js';
import { diagnosticEnv, runChild, sanitizedEnv } from '../src/child.js';
import { chooseTarget, matchesTarget, probe } from '../src/probe.js';
import { loadReproduction } from '../src/reports.js';
import {
  findHarnessAdapter, genericInventory, loadHarnessAdapter, GENERIC_PLUGIN_ENV, GENERIC_PROFILE_DIR_ENV,
  GENERIC_PROJECT_CWD_ENV, GENERIC_UI_MODE_ENV, GENERIC_WORKSPACE_DIR_ENV, GENERIC_WORKSPACE_ENV,
} from '../src/harness.js';

const candidates = (...ids) => ids.map((id) => ({ id, compatibility: { status: 'unknown', checks: [] } }));
const pass = (startupMs = 100) => ({ status: 'pass', startupMs, issues: [], warnings: [] });
const fail = (signature = 'target') => ({ status: 'fail', startupMs: null,
  issues: [{ kind: 'extension-load', signature, message: signature }], warnings: [] });
const has = (group, id) => group.some((candidate) => candidate.id === id);
const predicate = (...ids) => async (group) => ids.every((id) => has(group, id)) ? fail() : pass();

test('isolates a single failing plugin and offers a verified disable preview', async () => {
  const report = await bisect(candidates('a', 'b', 'c', 'd'), { runProbe: predicate('b') });
  assert.equal(report.status, 'isolated');
  assert.equal(report.verified, true);
  assert.deepEqual(report.culpritIds, ['b']);
  assert.deepEqual(report.alternatives, [{ id: 'b', status: 'pass', targetCleared: true }]);
  assert.ok(report.trace.some((entry) => entry.phase === 'verify-removal'));
});

test('finds a cross-partition two-extension conflict', async () => {
  const report = await bisect(candidates('a', 'b', 'c', 'd', 'e', 'f'), { runProbe: predicate('a', 'f') });
  assert.equal(report.status, 'isolated');
  assert.deepEqual(report.culpritIds, ['a', 'f']);
  assert.deepEqual(report.alternatives.map((entry) => entry.status), ['pass', 'pass']);
});

test('finds a three-way interaction and preserves original ordering', async () => {
  const report = await bisect(candidates('d', 'a', 'c', 'b', 'e'), { runProbe: predicate('d', 'c', 'e') });
  assert.equal(report.status, 'isolated');
  assert.deepEqual(report.culpritIds, ['d', 'c', 'e']);
});

test('does not conflate an unrelated error with the selected failure', async () => {
  const report = await bisect(candidates('a', 'b', 'c'), { runProbe: async (group) =>
    has(group, 'a') && has(group, 'c') ? fail('duplicate-flag') : has(group, 'b') ? fail('other-error') : pass() });
  assert.equal(report.status, 'isolated');
  assert.deepEqual(report.culpritIds, ['a', 'c']);
  assert.ok(report.alternatives.every((entry) => entry.status === 'fail' && entry.targetCleared));
});

test('reports baseline failures and clean loadouts separately', async () => {
  assert.equal((await bisect(candidates('a'), { runProbe: async () => fail() })).status, 'baseline-failed');
  assert.equal((await bisect(candidates('a'), { runProbe: async () => pass() })).status, 'not-reproduced');
  assert.equal((await bisect([], { runProbe: async () => pass() })).status, 'no-candidates');
});

test('requires repeated observations and respects the run budget', async () => {
  let fullRuns = 0;
  const report = await bisect(candidates('a'), { runProbe: async (group) => group.length && ++fullRuns === 1 ? fail() : pass() });
  assert.equal(report.status, 'unstable');
  assert.equal(report.verified, false);
  const limited = await bisect(candidates('a', 'b'), { runProbe: predicate('a'), maxRuns: 3 });
  assert.equal(limited.status, 'budget-exhausted');
  assert.equal(limited.verified, false);
  assert.equal(limited.trace.length, 3);
});

test('stops on cancellation and inconclusive infrastructure results', async () => {
  const controller = new AbortController();
  controller.abort();
  assert.equal((await bisect(candidates('a'), { runProbe: predicate('a'), signal: controller.signal })).status, 'cancelled');
  assert.equal((await bisect(candidates('a'), { runProbe: async () => ({ status: 'inconclusive', issues: [] }) })).status, 'inconclusive');
});

test('supports an explicit error fragment and reports an absent target', async () => {
  assert.equal((await bisect(candidates('a'), { match: 'other', runProbe: predicate('a') })).status, 'target-not-found');
  const target = chooseTarget(fail('Duplicate Tool Name'), 'tool name');
  assert.ok(matchesTarget(fail('Duplicate Tool Name'), target));
  assert.equal(matchesTarget(fail('Another error'), target), false);
});

test('profiles baseline-subtracted median startup and failing entries', async () => {
  const report = await diagnose(candidates('slow', 'broken'), {
    kind: 'profile', repeats: 3, runProbe: async (group) => has(group, 'broken') ? fail() : pass(has(group, 'slow') ? 300 : 100),
  });
  assert.equal(report.baseline.medianMs, 100);
  assert.equal(report.rows[0].medianMs, 300);
  assert.equal(report.rows[0].deltaMs, 200);
  assert.equal(report.rows[1].status, 'fail');
  assert.equal(report.rows[1].deltaMs, null);
  assert.equal(report.fullSet.status, 'fail');
  assert.equal(median([100, 400, 200, 300]), 250);
});

test('reports incomplete profile timing without a baseline estimate', async () => {
  const report = await diagnose(candidates('a', 'b'), { kind: 'profile', repeats: 3, maxRuns: 2, runProbe: async () => pass() });
  assert.equal(report.status, 'budget-exhausted');
  assert.equal(report.rows[0].deltaMs, null);
  assert.equal(report.rows[1].status, 'not-tested');
});

test('checks semver ranges and recognizes absent compatibility metadata', () => {
  assert.equal(compatibility({ peerDependencies: { '@earendil-works/pi-coding-agent': '^1.0.0' }, engines: { node: '>=22.19' } }, '1.10.0', 'v26.0.0').status, 'compatible');
  assert.equal(compatibility({ peerDependencies: { '@mariozechner/pi-coding-agent': '^0.80.0' } }, '1.10.0').status, 'incompatible');
  assert.equal(compatibility({ engines: { node: '>=30' } }, '1.10.0', 'v26.0.0').status, 'incompatible');
  assert.equal(compatibility({}, '1.10.0').status, 'unknown');
  assert.deepEqual(npmPackageName('npm:@scope/package@1.0.0'), { name: '@scope/package', spec: '1.0.0' });
  assert.equal(npmPackageName('npm:@scope/../../other'), null);
});

test('parses CLI and slash commands including Windows file paths', () => {
  const tokens = splitCommand('replay "D:\\pi work\\repro.json" --workspace scratch');
  assert.equal(tokens[1], 'D:\\pi work\\repro.json');
  assert.equal(parseCommand(tokens).action, 'replay');
  assert.equal(parseCommand(['disable']).action, 'disable');
  assert.throws(() => parseCommand(['disable'], true), /expects/);
  assert.throws(() => parseCommand(['run', '--repeats', '0'], true), /integer/);
  assert.throws(() => parseCommand(['list', '--wat']), /Unknown option/i);
  assert.throws(() => splitCommand('run "broken'), /Unclosed quote/);
  assert.deepEqual(parseCommand(['run', '-e', 'file.ts', '--only'], true).request, { extensions: ['file.ts'], only: true });
  assert.equal(parseCommand(['run', '--jsonl'], true).values.jsonl, true);
  assert.throws(() => parseCommand(['run', '--json', '--jsonl'], true), /either --json or --jsonl/);
  assert.throws(() => parseCommand(['run', '--harness-adapter', 'a.json', '--pi-root', '.'], true), /either/);
  assert.throws(() => parseCommand(['run', '--harness-adapter='], true), /non-empty path/);
  const piHelp = helpText('/agent-harness-bisect', false);
  assert.match(piHelp, /\/agent-harness-bisect disable/);
  assert.doesNotMatch(piHelp, /--harness-adapter|--jsonl/);
});

const project = fileURLToPath(new URL('../', import.meta.url));
const demo = 'examples/headless/adapter.json';

test('both CLI names use the same help and prefer an explicit adapter over the environment and Pi', async () => {
  const manifest = readJson(join(project, 'package.json'));
  const lock = readJson(join(project, 'package-lock.json'));
  assert.equal(manifest.name, 'agent-harness-bisect');
  assert.equal(PACKAGE_NAME, manifest.name);
  assert.equal(lock.name, manifest.name);
  assert.equal(lock.packages[''].name, manifest.name);
  const env = sanitizedEnv({ AGENT_HARNESS_ADAPTER: 'missing.json', PI_BISECT_PI_ROOT: 'missing-pi' });
  for (const name of ['agent-harness-bisect', 'pi-extension-bisect']) {
    const entry = manifest.bin[name];
    assert.equal(lock.packages[''].bin[name], entry.replace(/^\.\//, ''));
    const cli = (...args) => runChild(process.execPath, [entry, ...args], { cwd: project, env });
    const help = await cli('--help');
    assert.equal(help.code, 0, help.stderr);
    assert.match(help.stdout, /agent-harness-bisect run/);
    assert.match(help.stdout, /TUI, GUI, and headless/);
    assert.equal((await cli('--version')).stdout.trim(), manifest.version);
    const listed = await cli('list', '--harness-adapter', demo, '--json');
    assert.equal(listed.code, 0, listed.stderr);
    const { host, candidates } = JSON.parse(listed.stdout);
    assert.equal(host.uiMode, 'headless');
    assert.deepEqual(candidates.map(({ label }) => label), ['review.json', 'toolkit.json']);
  }
});

test('missing explicit adapters do not fall back and auto-detected adapters cannot run Pi repairs', async () => {
  const cli = (...args) => runChild(process.execPath, ['bin/agent-harness-bisect.js', ...args], {
    cwd: project, env: sanitizedEnv({ AGENT_HARNESS_ADAPTER: demo, PI_BISECT_PI_ROOT: 'missing-pi' }),
  });
  const missing = await cli('list', '--harness-adapter', 'not-present.json');
  assert.equal(missing.code, 2);
  assert.match(missing.stderr, /Harness adapter not found/);
  const repair = await cli('undo', 'not-present.json', '--jsonl');
  assert.equal(repair.code, 2);
  assert.match(JSON.parse(repair.stdout).message, /only available through the Pi integration/);
});

test('the headless demo isolates a two-plugin conflict without Pi', async () => {
  const host = loadHarnessAdapter(demo, project);
  const { candidates } = genericInventory({ host, cwd: project });
  const report = await bisect(candidates, {
    repeats: 1, runProbe: (group) => probe(group, { host, cwd: project }),
  });
  assert.equal(report.status, 'isolated', report.message);
  assert.match(report.target.description, /Duplicate command: review/);
  assert.deepEqual(report.culpritIds, candidates.map(({ id }) => id));
  assert.ok(report.alternatives.every(({ status }) => status === 'pass'));
});

test('selection rejects unknown and disabled entries', () => {
  const discovery = { candidates: [{ id: 'a', enabled: true }, { id: 'b', enabled: false }] };
  assert.deepEqual(selectCandidates(discovery).map((entry) => entry.id), ['a']);
  assert.throws(() => selectCandidates(discovery, ['b']), /disabled/);
});

test('bounds and masks child output and filters the diagnostic environment', async () => {
  assert.equal(cleanText('\x1b[31mapi_key=sk-abcdefghijk\x1b[0m'), 'api_key=<redacted>');
  const previous = process.env.BISECT_TEST_API_KEY;
  process.env.BISECT_TEST_API_KEY = 'fixture-secret';
  try {
    const env = diagnosticEnv('test-agent');
    assert.equal(env.BISECT_TEST_API_KEY, undefined);
    assert.equal(env.PI_OFFLINE, '1');
  } finally {
    if (previous === undefined) delete process.env.BISECT_TEST_API_KEY;
    else process.env.BISECT_TEST_API_KEY = previous;
  }
  const result = await runChild(process.execPath, ['-e', 'process.stdout.write("x".repeat(2048));'], { maxBytes: 128, timeoutMs: 4000 });
  assert.equal(result.reason, 'output-limit');
});

test('supports a harness-neutral probe adapter with explicit plugin paths', async () => {
  const root = mkdtempSync(join(tmpdir(), 'generic-harness-test-'));
  try {
    const plugin = join(root, 'plugin.js');
    const adapter = join(root, 'adapter.json');
    const runner = join(root, 'probe.mjs');
    writeFileSync(plugin, 'export default {}\n');
    writeFileSync(runner, `import { existsSync } from 'node:fs';\nfor await (const _ of process.stdin) {}\nconst plugins = JSON.parse(process.env.${GENERIC_PLUGIN_ENV} || '[]');\nif (process.env.${GENERIC_UI_MODE_ENV} !== 'gui' || process.env.HOME !== process.env.${GENERIC_PROFILE_DIR_ENV} || !existsSync(process.env.${GENERIC_PROFILE_DIR_ENV}) || !existsSync(process.env.${GENERIC_WORKSPACE_DIR_ENV}) || !process.env.${GENERIC_PROJECT_CWD_ENV} || !process.env.${GENERIC_WORKSPACE_ENV}) process.exit(8);\nconsole.log(JSON.stringify({type:'ready', startupMs:7}));\nif (plugins.some((entry) => entry.includes('broken'))) console.log(JSON.stringify({type:'issue', kind:'plugin-load', message:'fixture plugin failed', path:plugins.find((entry) => entry.includes('broken'))}));\nelse console.log(JSON.stringify({type:'warning', message:'fixture warning'}));\n`);
    writeFileSync(adapter, JSON.stringify({ schemaVersion: 1, name: 'fixture-harness', version: '1.0.0', uiMode: 'gui', protocol: 'jsonl',
      command: process.execPath, args: [runner], plugins: ['./plugin.js'] }));
    const host = loadHarnessAdapter(adapter, root);
    const request = { host, cwd: root, agentDir: root, only: true, extensions: [plugin] };
    const discovery = genericInventory(request);
    assert.equal(discovery.candidates.length, 1);
    assert.equal(discovery.candidates[0].path, plugin);
    const result = await probe(discovery.candidates, { host, cwd: root, workspace: 'scratch', timeoutMs: 4000 });
    assert.equal(result.status, 'pass');
    assert.equal(result.startupMs, 7);
    assert.deepEqual(result.warnings, ['fixture warning']);
    const failed = await probe([{ path: join(root, 'broken.js') }], { host, cwd: root, workspace: 'scratch', timeoutMs: 4000 });
    assert.equal(failed.status, 'fail');
    assert.equal(failed.issues[0].kind, 'plugin-load');
    const automatic = genericInventory({ host, cwd: root, agentDir: root });
    assert.equal(automatic.candidates.length, 1);
    const conventional = join(root, '.agent-harness.json');
    writeFileSync(conventional, JSON.stringify({ schemaVersion: 1, name: 'auto-harness', command: process.execPath,
      args: [runner], plugins: ['./plugin.js'] }));
    assert.equal(findHarnessAdapter(root).name, 'auto-harness');
    writeFileSync(join(root, 'broken.js'), 'export default {}\n');
    writeFileSync(conventional, JSON.stringify({ schemaVersion: 1, name: 'auto-gui-fixture', version: '1.0.0',
      command: process.execPath, args: [runner], uiMode: 'gui', protocol: 'jsonl', plugins: ['./plugin.js', './broken.js'] }));
    const cli = fileURLToPath(new URL('../bin/agent-harness-bisect.js', import.meta.url));
    const cliResult = await runChild(process.execPath, [cli, 'run', '--repeats', '1', '--max-runs', '20',
      '--out', join(root, 'reports'), '--jsonl'], { cwd: root, timeoutMs: 30_000 });
    assert.equal(cliResult.code, 0, cliResult.stderr);
    const records = cliResult.stdout.trim().split('\n').map((line) => JSON.parse(line));
    assert.ok(records.some((record) => record.type === 'progress'));
    assert.equal(records.at(-1).type, 'result');
    assert.equal(records.at(-1).data.report.harness.uiMode, 'gui');
    assert.equal(records.at(-1).data.report.status, 'isolated');
    assert.equal(loadReproduction(records.at(-1).data.reproPath).kind, 'agent-harness-bisect-repro');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('validates reproduction file paths and schema', () => {
  const root = mkdtempSync(join(tmpdir(), 'bisect-repro-test-'));
  try {
    const path = join(root, 'repro.json');
    const data = { schemaVersion: 1, kind: 'pi-extension-bisect-repro', workspace: 'scratch', cwd: root,
      candidates: [{ id: 'a', path: join(root, 'extension.ts') }], target: { type: 'contains', value: 'error' }, timeoutMs: 2000 };
    writeFileSync(path, JSON.stringify(data));
    assert.deepEqual(loadReproduction(path), data);
    data.kind = 'agent-harness-bisect-repro';
    writeFileSync(path, JSON.stringify(data));
    assert.deepEqual(loadReproduction(path), data);
    data.candidates[0].path = 'npm:not-a-local-file';
    writeFileSync(path, JSON.stringify(data));
    assert.throws(() => loadReproduction(path), /invalid extension path/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
