import { bisect } from './bisect.js';
import { diagnose } from './diagnostics.js';
import { inventory } from './service.js';
import { selectCandidates } from './inventory.js';
import { probe } from './probe.js';
import { diagnosticOptions } from './commands.js';
import { loadReproduction, replay, saveReport } from './reports.js';
import { absolutePath, cleanText } from './common.js';

export async function runDiagnostic(action, request, args, options = {}, discovery) {
  const opts = diagnosticOptions(options, request.cwd);
  discovery ||= await inventory(request, opts);
  const candidates = selectCandidates(discovery, args);
  const runOptions = { ...opts, host: request.host, cwd: request.cwd };
  opts.onProgress?.({ phase: 'prepare', index: 0, maxRuns: opts.maxRuns, candidates });
  const data = action === 'run'
    ? await bisect(candidates, { ...runOptions, runProbe: (group) => probe(group, runOptions) })
    : await diagnose(candidates, { ...runOptions, kind: action, runProbe: (group) => probe(group, runOptions) });
  if (discovery.issues.length && ['not-reproduced', 'no-candidates', 'complete'].includes(data.status)) {
    data.status = 'incomplete-inventory';
    if (action === 'run') data.message = 'The resolved entries did not reproduce a failure. Some configured resources could not be inspected.';
  }
  return saveReport(request, discovery, candidates, data, opts);
}

export async function runReplay(request, path, options = {}) {
  const reproduction = loadReproduction(absolutePath(path, request.cwd));
  const opts = diagnosticOptions({
    ...options,
    workspace: options.workspace || reproduction.workspace,
    timeoutMs: options.timeoutMs ?? reproduction.timeoutMs,
  }, request.cwd);
  const data = await replay(request, reproduction, opts);
  return saveReport({ ...request, cwd: reproduction.cwd || request.cwd }, null, reproduction.candidates, data, opts);
}

function harnessLabel(host) {
  return host?.kind === 'generic' ? `${host.name} ${host.version}` : `Pi ${host.version}`;
}

export function inventoryText(discovery) {
  const enabled = discovery.candidates.filter((candidate) => candidate.enabled).length;
  return [
    `${harnessLabel(discovery.host)} · ${enabled} enabled / ${discovery.candidates.length} entries`,
    ...(discovery.host?.kind === 'generic'
      ? [`UI mode: ${discovery.host.uiMode} · ${discovery.host.protocol} protocol`]
      : [`Project resources: ${discovery.projectTrusted ? 'included' : 'excluded'}`]),
    ...discovery.candidates.map((candidate) => `${candidate.enabled ? '[on] ' : '[off]'} ${candidate.id}  ${candidate.label}  (${candidate.compatibility.status})`),
    ...discovery.issues.map((issue) => `Discovery warning: ${issue}`),
  ].map((line) => cleanText(line, 1000)).join('\n');
}

function timing(value) {
  return value === null || value === undefined ? '—' : `${value} ms`;
}

export function resultText(saved) {
  const { report, reportPath, reproPath } = saved;
  const candidates = new Map(report.candidates.map((candidate) => [candidate.id, candidate]));
  const identity = report.harness || report.pi;
  const label = identity?.kind === 'generic'
    ? `${identity.name} ${identity.version} · ${identity.uiMode || 'headless'}/${identity.protocol || 'exit-code'}`
    : `Pi ${identity?.version || 'unknown'}`;
  const lines = [`${label} · ${report.kind} · ${report.status}`];
  if (report.kind === 'bisect') {
    lines.push(report.message, `${report.trace.length} probes`);
    if (report.target) lines.push(`Selected error: ${report.target.description || report.target.value}`);
    if (report.culpritIds.length) {
      lines.push(report.verified ? 'Verified culprit entries' : 'Remaining candidate entries');
      for (const id of report.culpritIds) lines.push(`  ${id}  ${candidates.get(id)?.label || id}`);
    }
    for (const alternative of report.alternatives || []) {
      const label = candidates.get(alternative.id)?.label || alternative.id;
      const state = alternative.status === 'pass' ? 'passed' : alternative.targetCleared ? 'other failure remains' : 'selected error remains';
      const preview = report.harness ? 'Test without' : 'Disable preview';
      lines.push(`${preview}: ${label} → ${state}`);
    }
    if (reproPath) lines.push(`Reproduction: ${reproPath}`);
  } else if (report.kind === 'profile' || report.kind === 'check') {
    lines.push(`Baseline: ${report.baseline.status}, ${timing(report.baseline.medianMs)}`,
      `Full set: ${report.fullSet.status}, ${timing(report.fullSet.medianMs)}`);
    const rows = [...report.rows].sort((a, b) => (b.deltaMs ?? -Infinity) - (a.deltaMs ?? -Infinity));
    for (const row of rows) {
      const label = candidates.get(row.id)?.label || row.id;
      const delta = row.deltaMs === null ? '—' : `${row.deltaMs >= 0 ? '+' : ''}${row.deltaMs} ms`;
      const metadata = report.harness ? '' : ` [peer: ${row.compatibility.status}]`;
      lines.push(`${row.id}  ${row.status.toUpperCase()}  ${timing(row.medianMs)}  (${delta})  ${label}${metadata}`);
      for (const issue of row.issues.slice(0, 1)) lines.push(`  ${issue.message}`);
    }
    for (const issue of report.fullSet.issues.slice(0, 3)) lines.push(`Full-set error: ${issue.message}`);
  } else if (report.kind === 'replay') {
    lines.push(...report.drift.map((item) => `Drift: ${item}`));
    for (const issue of report.result.issues.slice(0, 3)) lines.push(issue.message);
  }
  if (report.inventory?.issues.length) lines.push(...report.inventory.issues.map((issue) => `Discovery warning: ${issue}`));
  lines.push(`Report: ${reportPath}`);
  return lines.map((line) => cleanText(line, 1500)).join('\n');
}

export function diagnosticExitCode(report) {
  if (report.kind === 'bisect') return ['isolated', 'not-reproduced', 'no-candidates'].includes(report.status) ? 0 : 2;
  if (report.kind === 'replay') return report.status === 'reproduced' ? 0 : report.status === 'not-reproduced' ? 1 : 2;
  if (report.status !== 'complete') return 2;
  return report.fullSet.status === 'fail' || report.rows.some((row) =>
    ['fail', 'unstable'].includes(row.status) || row.compatibility.status === 'incompatible') ? 1 : 0;
}
