import { DEFAULT_MAX_RUNS, median } from './common.js';

function timing(results) {
  const samples = results.filter((result) => result.status === 'pass' && result.startupMs !== null)
    .map((result) => result.startupMs);
  return { samples, medianMs: samples.length === results.length && samples.length ? median(samples) : null };
}

function outcome(results) {
  if (!results.length) return 'not-tested';
  if (results.every((result) => result.status === 'pass')) return 'pass';
  if (results.every((result) => result.status === 'fail')) return 'fail';
  if (results.some((result) => result.status === 'cancelled')) return 'cancelled';
  if (results.some((result) => result.status === 'inconclusive')) return 'inconclusive';
  return 'unstable';
}

/** Cold-start timing and individual/full-set compatibility probes. */
export async function diagnose(candidates, options) {
  const profile = options.kind === 'profile';
  const repeats = options.repeats ?? (profile ? 3 : 1);
  const maxRuns = options.maxRuns ?? DEFAULT_MAX_RUNS;
  const trace = [];
  let status = 'complete';
  const rows = candidates.map((candidate) => ({
    id: candidate.id, compatibility: candidate.compatibility, results: [],
  }));

  async function sample(group, phase, destination) {
    if (options.signal?.aborted) { status = 'cancelled'; return; }
    if (trace.length >= maxRuns) { status = 'budget-exhausted'; return; }
    options.onProgress?.({ index: trace.length + 1, maxRuns, phase, candidates: group });
    const result = await options.runProbe(group);
    destination.push(result);
    trace.push({ index: trace.length + 1, phase, ids: group.map((candidate) => candidate.id), result });
    if (result.status === 'cancelled') status = 'cancelled';
    if (result.status === 'inconclusive') status = 'inconclusive';
  }

  const baseline = [];
  const full = [];
  // Interleave baseline and candidate samples to reduce the effect of warm filesystem caches.
  for (let attempt = 0; attempt < repeats && status === 'complete'; attempt++) {
    await sample([], 'baseline', baseline);
    if (status !== 'complete') break;
    if (baseline.at(-1).status !== 'pass') { status = 'baseline-failed'; break; }
    for (let index = 0; index < candidates.length && status === 'complete'; index++) {
      await sample([candidates[index]], 'individual', rows[index].results);
    }
    if (status === 'complete' && candidates.length) await sample(candidates, 'full-set', full);
  }
  const baselineTiming = timing(baseline);
  return {
    kind: options.kind,
    status,
    baseline: { status: outcome(baseline), runs: baseline.length, ...baselineTiming },
    fullSet: { status: outcome(full), runs: full.length, ...timing(full), issues: full.flatMap((result) => result.issues).slice(0, 20) },
    rows: rows.map(({ results, ...row }) => {
      const measured = timing(results);
      return {
        ...row,
        status: outcome(results),
        runs: results.length,
        ...measured,
        deltaMs: baseline.length !== repeats || results.length !== repeats ||
          baselineTiming.medianMs === null || measured.medianMs === null
          ? null : measured.medianMs - baselineTiming.medianMs,
        issues: results.flatMap((result) => result.issues).slice(0, 10),
      };
    }),
    trace,
  };
}
