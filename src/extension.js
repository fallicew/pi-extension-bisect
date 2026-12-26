import { getAgentDir, getPackageDir, parseArgs } from '@earendil-works/pi-coding-agent';
import { Text, matchesKey, truncateToWidth } from '@earendil-works/pi-tui';
import { ACTIONS, helpText, parseCommand, splitCommand } from './commands.js';
import { findHost, resolveCliSource } from './host.js';
import { PACKAGE_NAME, absolutePath, cleanText } from './common.js';
import { npmPackageName } from './inventory.js';
import { inventory } from './service.js';
import { inventoryText, resultText, runDiagnostic, runReplay } from './app.js';
import { applyPlan, describePlan, planDisable, planRollback, readRepairRecord, undo } from './repair.js';

const COMMAND = PACKAGE_NAME;
const LEGACY_COMMAND = 'extension-bisect';
const STATUS = COMMAND;
const MENU = [
  ['Run automatic conflict bisect', 'run'],
  ['Profile startup performance', 'profile'],
  ['Check compatibility', 'check'],
  ['List extensions', 'list'],
  ['Disable an extension', 'disable'],
  ['Roll back an npm package', 'rollback'],
  ['Replay a reproduction report', 'replay'],
  ['Undo a repair', 'undo'],
  ['Help', 'help'],
];

function requestFor(ctx, options) {
  const launch = parseArgs(process.argv.slice(2));
  const launchSources = (launch.extensions || []).map((source) => resolveCliSource(source, process.cwd()));
  return {
    host: findHost(getPackageDir()),
    agentDir: absolutePath(getAgentDir()),
    cwd: ctx.cwd,
    projectTrusted: ctx.isProjectTrusted(),
    // In a rescue launch (pi -ne -e this-extension), the command still diagnoses
    // configured packages. --only explicitly limits it to supplied paths.
    extensions: options.only ? (options.extensions || []) : [...launchSources, ...(options.extensions || [])],
    only: options.only || false,
    noMcp: options.noMcp || launch.noMcp || false,
  };
}

async function showText(ctx, title, content, allowRepair = false) {
  if (ctx.mode !== 'tui') {
    ctx.ui.notify(content, 'info');
    return undefined;
  }
  return ctx.ui.custom((tui, theme, keybindings, done) => {
    const text = new Text(content, 0, 0);
    let offset = 0;
    let pageSize = 12;
    let maxOffset = 0;
    return {
      capturesViewportInput: true,
      render(width) {
        const lines = text.render(width);
        pageSize = Math.max(3, Math.min(24, (tui.terminal.rows || 24) - 8));
        maxOffset = Math.max(0, lines.length - pageSize);
        offset = Math.max(0, Math.min(offset, maxOffset));
        const position = `${offset + 1}–${Math.min(lines.length, offset + pageSize)}/${lines.length}`;
        const hint = `↑↓ scroll · PgUp/PgDn page · Enter/Esc close${allowRepair ? ' · D disable' : ''}`;
        return [
          truncateToWidth(theme.fg('accent', theme.bold(title)), width),
          '',
          ...lines.slice(offset, offset + pageSize),
          '',
          truncateToWidth(theme.fg('muted', `${position} · ${hint}`), width),
        ];
      },
      handleInput(input) {
        if (keybindings.matches(input, 'tui.select.cancel') || keybindings.matches(input, 'tui.select.confirm')) {
          done(undefined);
          return;
        }
        if (allowRepair && (input.toLowerCase() === 'd' || matchesKey(input, 'd'))) {
          done('disable');
          return;
        }
        if (keybindings.matches(input, 'tui.select.up')) offset--;
        else if (keybindings.matches(input, 'tui.select.down')) offset++;
        else if (keybindings.matches(input, 'tui.select.pageUp')) offset -= pageSize;
        else if (keybindings.matches(input, 'tui.select.pageDown')) offset += pageSize;
        else return;
        offset = Math.max(0, Math.min(offset, maxOffset));
        tui.requestRender();
      },
      invalidate() { text.invalidate(); },
    };
  });
}

async function pickCandidate(ctx, discovery, title, predicate, alternatives = []) {
  const candidates = discovery.candidates.filter(predicate);
  if (!candidates.length) {
    ctx.ui.notify('No matching extensions are available.', 'warning');
    return undefined;
  }
  const choices = candidates.map((candidate) => {
    const alternative = alternatives.find((entry) => entry.id === candidate.id);
    const suffix = alternative?.status === 'pass' ? ' · full-set removal passed'
      : alternative?.targetCleared ? ' · other error remains' : alternative ? ' · error remains' : '';
    return `${candidate.id}  ${cleanText(candidate.label, 180)}${suffix}`;
  });
  const selected = await ctx.ui.select(title, choices);
  return candidates[choices.indexOf(selected)];
}

export default function agentHarnessBisect(pi) {
  let activeController;
  let busy = false;
  pi.on('session_shutdown', () => activeController?.abort());

  async function work(ctx, title, operation, cancellable = true) {
    const controller = new AbortController();
    activeController = controller;
    try {
      if (ctx.mode !== 'tui') {
        ctx.ui.setStatus(STATUS, title);
        return await operation({ signal: controller.signal, onProgress(progress) {
          ctx.ui.setStatus(STATUS, `Bisect ${progress.index}/${progress.maxRuns} · ${progress.phase}`);
        } });
      }
      const outcome = await ctx.ui.custom((tui, theme, keybindings, done) => {
        let finished = false;
        let disposed = false;
        let progressText = 'Preparing…';
        let groupText = '';
        const update = (progress) => {
          if (disposed) return;
          progressText = `Probe ${progress.index}/${progress.maxRuns} · ${progress.phase} · ${progress.candidates.length} entries`;
          groupText = progress.candidates.slice(0, 3).map((candidate) => candidate.label).join(' · ');
          if (progress.candidates.length > 3) groupText += ' · …';
          tui.requestRender();
        };
        function complete(outcome) {
          finished = true;
          if (!disposed) done(outcome);
        }
        Promise.resolve().then(() => operation({ signal: controller.signal, onProgress: update }))
          .then((value) => complete({ value }), (error) => complete({ error }));
        return {
          render(width) {
            const lines = [
              theme.fg('accent', theme.bold(title)),
              theme.fg('muted', controller.signal.aborted ? 'Stopping…' : progressText),
              ...(groupText ? [theme.fg('dim', cleanText(groupText, 350))] : []),
              ...(cancellable ? [theme.fg('dim', 'Esc to cancel')] : []),
            ];
            return lines.map((line) => truncateToWidth(line, width));
          },
          handleInput(input) {
            if (cancellable && (keybindings.matches(input, 'tui.select.cancel') || matchesKey(input, 'ctrl+c'))) {
              controller.abort();
              tui.requestRender();
            }
          },
          invalidate() {},
          dispose() {
            disposed = true;
            if (!finished) controller.abort();
          },
        };
      });
      if (!outcome) throw new Error('Diagnostic closed.');
      if (outcome.error) throw outcome.error;
      return outcome.value;
    } finally {
      if (activeController === controller) activeController = undefined;
      if (ctx.mode !== 'tui') ctx.ui.setStatus(STATUS, undefined);
    }
  }

  async function discover(ctx, request) {
    return work(ctx, 'Discovering extensions', (progress) => inventory(request, progress));
  }

  async function repair(ctx, action, request, args, diagnosis) {
    const discovery = await discover(ctx, request);
    const selectedIds = diagnosis?.culpritIds;
    if (diagnosis) {
      for (const id of diagnosis.originalIds) {
        const tested = diagnosis.candidates.find((candidate) => candidate.id === id);
        const current = discovery.candidates.find((candidate) => candidate.id === id);
        if (!current?.enabled || tested.entryHash !== current.entryHash || tested.version !== current.version) {
          throw new Error('The tested extension set changed. Run the bisect again before applying a repair.');
        }
      }
    }
    let [id, version] = args;
    if (!id) {
      const selected = await pickCandidate(ctx, discovery, action === 'disable' ? 'Disable which extension?' : 'Choose an npm package', (candidate) => {
        if (candidate.scope === 'temporary') return false;
        if (selectedIds && !selectedIds.includes(candidate.id)) return false;
        return action === 'disable' ? candidate.enabled : Boolean(npmPackageName(candidate.source || ''));
      }, diagnosis?.alternatives);
      if (!selected) return;
      id = selected.id;
      if (action === 'rollback') {
        version = await ctx.ui.input(`Exact npm version for ${cleanText(selected.packageName || selected.label, 150)}`, selected.version || '1.0.0');
        if (!version?.trim()) return;
        version = version.trim();
      }
    }
    const plan = action === 'disable'
      ? await work(ctx, 'Verifying the configuration change', (progress) => planDisable(request, discovery, id, progress))
      : planRollback(request, discovery, id, version);
    if (!await ctx.ui.confirm('Apply extension repair?', cleanText(describePlan(plan), 3000))) return;
    const result = await work(ctx, 'Applying extension repair', (progress) => applyPlan(plan, progress), false);
    ctx.ui.notify(`Applied ${action}. Recovery record:\n${result.journal}\nRestart Pi to use the updated configuration.`, 'info');
  }

  const commandDefinition = {
    description: 'Agent Harness Bisect: diagnose Pi extension conflicts, measure startup, and manage repairs',
    getArgumentCompletions(prefix) {
      const choices = ACTIONS.filter((action) => action.startsWith(prefix));
      return choices.length ? choices.map((value) => ({ value, label: value })) : null;
    },
    async handler(raw, ctx) {
      if (!ctx.hasUI) return;
      if (busy || !ctx.isIdle()) {
        ctx.ui.notify('Run extension diagnostics when Pi is idle.', 'warning');
        return;
      }
      busy = true;
      try {
        const command = parseCommand(splitCommand(raw));
        let { action, args } = command;
        if (action === 'menu') {
          const choice = await ctx.ui.select('Agent Harness Bisect', MENU.map(([label]) => label));
          action = MENU.find(([label]) => label === choice)?.[1];
          if (!action) return;
        }
        if (action === 'help') {
          await showText(ctx, 'Agent Harness Bisect help', helpText(`/${COMMAND}`, false));
          return;
        }
        const request = requestFor(ctx, command.request);
        const options = command.options;
        if (action === 'list') {
          const discovery = await discover(ctx, request);
          await showText(ctx, 'Installed extension entries', inventoryText(discovery));
        } else if (['run', 'profile', 'check'].includes(action)) {
          const saved = await work(ctx, action === 'run' ? 'Finding the failing extension combination' :
            action === 'profile' ? 'Measuring extension startup' : 'Checking extension compatibility',
            (progress) => runDiagnostic(action, request, args, { ...options, ...progress }));
          const repairable = saved.report.verified && saved.report.candidates.some((candidate) =>
            saved.report.culpritIds.includes(candidate.id) && candidate.scope !== 'temporary');
          const choice = await showText(ctx, 'Agent Harness Bisect result', resultText(saved), repairable);
          if (choice === 'disable') await repair(ctx, 'disable', request, [], saved.report);
        } else if (action === 'disable' || action === 'rollback') {
          await repair(ctx, action, request, args);
        } else {
          const file = args[0] || await ctx.ui.input(action === 'replay' ? 'Path to repro.json' : 'Path to repair.json');
          if (!file?.trim()) return;
          if (action === 'replay') {
            const saved = await work(ctx, 'Replaying the startup failure', (progress) => runReplay(request, file.trim(), { ...options, ...progress }));
            await showText(ctx, 'Reproduction result', resultText(saved));
          } else {
            const record = readRepairRecord(request, absolutePath(file.trim(), ctx.cwd));
            if (!await ctx.ui.confirm('Restore previous extension configuration?', cleanText(record.candidate?.label || record.action))) return;
            const result = await work(ctx, 'Restoring previous configuration', (progress) => undo(request, record, progress), false);
            ctx.ui.notify(`Restored ${result.path}\nRestart Pi to use the recovered configuration.`, 'info');
          }
        }
      } catch (error) {
        ctx.ui.notify(cleanText(error?.message ?? error, 4000), 'error');
      } finally {
        busy = false;
      }
    },
  };
  pi.registerCommand(COMMAND, commandDefinition);
  pi.registerCommand(LEGACY_COMMAND, {
    ...commandDefinition,
    description: `Legacy alias for /${COMMAND}`,
  });
}
