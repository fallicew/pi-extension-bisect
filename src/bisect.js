import { DEFAULT_MAX_RUNS } from './common.js';
import { chooseTarget, matchesTarget } from './probe.js';

class DiagnosticStop extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

function partitions(items, count) {
  return Array.from({ length: count }, (_, index) =>
    items.slice(Math.floor(index * items.length / count), Math.floor((index + 1) * items.length / count)));
}

/** Delta debugging. The selected failure must survive reductions and fresh verification. */
export async function bisect(candidates, options) {
  const trace = [];
  const cache = new Map();
  const repeats = options.repeats ?? 2;
  const maxRuns = options.maxRuns ?? DEFAULT_MAX_RUNS;
  let current = [...candidates];
  let target = null;
  let initial = null;
  let baseline = null;
  let fullConfirmed = false;
  const alternatives = [];

  async function run(group, phase, fresh = false) {
    if (options.signal?.aborted) throw new DiagnosticStop('cancelled', 'Diagnostic cancelled.');
    const ids = group.map((candidate) => candidate.id);
    const key = JSON.stringify(ids);
    if (!fresh && cache.has(key)) return cache.get(key);
    if (trace.length >= maxRuns) throw new DiagnosticStop('budget-exhausted', 'The diagnostic run limit was reached.');
    options.onProgress?.({ index: trace.length + 1, maxRuns, phase, candidates: group });
    const result = await options.runProbe(group);
    trace.push({ index: trace.length + 1, phase, ids, result });
    if (result.status === 'cancelled') throw new DiagnosticStop('cancelled', 'Diagnostic cancelled.');
    if (result.status === 'inconclusive') {
      throw new DiagnosticStop('inconclusive', result.issues?.[0]?.message || 'The harness probe could not complete.');
    }
    cache.set(key, result);
    return result;
  }

  function report(status, message) {
    return {
      kind: 'bisect', status, message, verified: status === 'isolated', target, baseline, initial,
      originalIds: candidates.map((candidate) => candidate.id),
      culpritIds: fullConfirmed ? current.map((candidate) => candidate.id) : [],
      alternatives,
      trace,
    };
  }

  try {
    for (let attempt = 0; attempt < repeats; attempt++) {
      baseline = await run([], 'baseline', true);
      if (baseline.status !== 'pass') return report('baseline-failed', 'The harness failed to start with no plugins selected.');
    }
    if (!current.length) return report('no-candidates', 'There are no enabled plugins to test.');
    initial = await run(current, 'full-set', true);
    if (initial.status === 'pass') {
      // A clean run is repeated before declaring that the failure was not reproduced.
      for (let attempt = 1; attempt < repeats; attempt++) {
        const repeated = await run(current, 'confirm-full-set', true);
        if (repeated.status !== 'pass') return report('unstable', 'The full set produced inconsistent results.');
      }
      return report('not-reproduced', 'The full plugin set started successfully.');
    }
    target = chooseTarget(initial, options.match);
    if (!target) return report('target-not-found', 'The requested error was absent from the full-set failure.');
    for (let attempt = 1; attempt < repeats; attempt++) {
      if (!matchesTarget(await run(current, 'confirm-full-set', true), target)) {
        return report('unstable', 'The selected failure did not repeat with the full plugin set.');
      }
    }
    fullConfirmed = true;

    let granularity = Math.min(2, current.length);
    while (current.length > 1) {
      const subsets = partitions(current, granularity);
      const complements = subsets.map((subset) => {
        const removed = new Set(subset.map((candidate) => candidate.id));
        return current.filter((candidate) => !removed.has(candidate.id));
      });
      let reduced = false;
      for (const group of [...subsets, ...complements]) {
        if (!group.length || group.length === current.length) continue;
        if (!matchesTarget(await run(group, 'reduce'), target)) continue;
        current = group;
        granularity = Math.min(current.length, Math.max(2, granularity - 1));
        reduced = true;
        break;
      }
      if (reduced) continue;
      if (granularity >= current.length) break;
      granularity = Math.min(current.length, granularity * 2);
    }

    for (let attempt = 0; attempt < repeats; attempt++) {
      if (!matchesTarget(await run(current, 'verify-culprits', true), target)) {
        return report('unstable', 'The reduced set did not reproduce the selected failure consistently.');
      }
    }
    for (const candidate of current) {
      const remaining = current.filter((entry) => entry.id !== candidate.id);
      for (let attempt = 0; attempt < repeats; attempt++) {
        if (matchesTarget(await run(remaining, 'verify-removal', true), target)) {
          return report('unstable', 'A fresh removal check still reproduced the selected failure.');
        }
      }
    }
    // Verify possible fixes against the original tested set too. A reduced
    // reproduction can omit an independent failure elsewhere in the loadout.
    for (const candidate of current) {
      if (options.signal?.aborted) return report('cancelled', 'Diagnostic cancelled.');
      if (trace.length >= maxRuns) break;
      const remaining = candidates.filter((entry) => entry.id !== candidate.id);
      try {
        const result = await run(remaining, 'verify-full-removal', true);
        alternatives.push({ id: candidate.id, status: result.status, targetCleared: !matchesTarget(result, target) });
      } catch (error) {
        if (!(error instanceof DiagnosticStop)) throw error;
        if (error.status === 'cancelled') return report('cancelled', error.message);
        break;
      }
    }
    return report('isolated', current.length === 1
      ? 'One plugin independently reproduces the selected startup failure.'
      : 'This plugin combination reproduces the selected failure. Removing any one member eliminates that signature in the reduced set.');
  } catch (error) {
    if (error instanceof DiagnosticStop) return report(error.status, error.message);
    throw error;
  }
}
