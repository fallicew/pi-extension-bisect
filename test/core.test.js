import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { bisect } from '../src/bisect.js';
import { diagnose } from '../src/diagnostics.js';
import { compatibility, npmPackageName, selectCandidates } from '../src/inventory.js';
import { cleanText, median } from '../src/common.js';
import { parseCommand, splitCommand } from '../src/commands.js';
import { diagnosticEnv, runChild } from '../src/child.js';
import { chooseTarget, matchesTarget } from '../src/probe.js';
import { loadReproduction } from '../src/reports.js';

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

test('validates reproduction file paths and schema', () => {
  const root = mkdtempSync(join(tmpdir(), 'bisect-repro-test-'));
  try {
    const path = join(root, 'repro.json');
    const data = { schemaVersion: 1, kind: 'pi-extension-bisect-repro', workspace: 'scratch', cwd: root,
      candidates: [{ id: 'a', path: join(root, 'extension.ts') }], target: { type: 'contains', value: 'error' }, timeoutMs: 2000 };
    writeFileSync(path, JSON.stringify(data));
    assert.deepEqual(loadReproduction(path), data);
    data.candidates[0].path = 'npm:not-a-local-file';
    writeFileSync(path, JSON.stringify(data));
    assert.throws(() => loadReproduction(path), /invalid extension path/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
