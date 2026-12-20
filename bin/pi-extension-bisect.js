#!/usr/bin/env node
import { statSync } from 'node:fs';
import { parseCommand, helpText } from '../src/commands.js';
import { absolutePath, cleanText, readJson } from '../src/common.js';
import { defaultAgentDir, findHost } from '../src/host.js';
import { inventory } from '../src/service.js';
import { publicInventory } from '../src/inventory.js';
import { diagnosticExitCode, inventoryText, resultText, runDiagnostic, runReplay } from '../src/app.js';
import { applyPlan, describePlan, planDisable, planRollback, readRepairRecord, undo } from '../src/repair.js';

async function main() {
  const command = parseCommand(process.argv.slice(2), true);
  const { action, args, values } = command;
  if (action === 'help') {
    console.log(helpText());
    return 0;
  }
  if (action === 'version') {
    console.log(readJson(new URL('../package.json', import.meta.url)).version);
    return 0;
  }

  const cwd = absolutePath(values.cwd || process.cwd());
  if (!statSync(cwd).isDirectory()) throw new Error('The project path must be a directory.');
  const host = findHost(values['pi-root']);
  const agentDir = values['agent-dir'] ? absolutePath(values['agent-dir']) : defaultAgentDir(host);
  const request = { ...command.request, host, cwd, agentDir };
  const controller = new AbortController();
  const cancel = () => controller.abort();
  process.on('SIGINT', cancel);
  process.on('SIGTERM', cancel);
  const options = { ...command.options, signal: controller.signal };
  if (!values.json && process.stderr.isTTY) {
    options.onProgress = ({ index, maxRuns, phase, candidates }) => {
      process.stderr.write(`Probe ${index}/${maxRuns} · ${phase} · ${candidates.length} entries\n`);
    };
  }
  function output(data, text) {
    console.log(values.json ? JSON.stringify(data, null, 2) : text);
  }

  try {
    if (action === 'replay' || ['run', 'profile', 'check'].includes(action)) {
      const saved = action === 'replay'
        ? await runReplay(request, args[0], options)
        : await runDiagnostic(action, request, args, options);
      output(saved, resultText(saved));
      return controller.signal.aborted ? 130 : diagnosticExitCode(saved.report);
    }
    if (action === 'undo') {
      const record = readRepairRecord(request, absolutePath(args[0], cwd));
      if ((record.scope === 'project' || record.action === 'rollback') && request.projectTrusted === undefined) {
        request.projectTrusted = (await inventory(request, options)).projectTrusted;
      }
      if (!values.yes) {
        output({ action, status: 'preview', scope: record.scope, candidate: record.candidate, package: record.package },
          `Restore ${record.candidate?.label || 'previous settings'}\nUse --yes to apply this recovery record.`);
        return 0;
      }
      const result = await undo(request, record, options);
      output(result, `Restored ${result.path}\nRestart Pi to use the recovered configuration.`);
      return 0;
    }

    const discovery = await inventory(request, options);
    if (action === 'list') {
      output(publicInventory(discovery), inventoryText(discovery));
      return discovery.issues.length ? 2 : 0;
    }
    const plan = action === 'disable'
      ? await planDisable(request, discovery, args[0], options)
      : planRollback(request, discovery, args[0], args[1]);
    if (!values.yes) {
      output({ action, status: 'preview', id: plan.candidate.id, scope: plan.scope, field: plan.field,
        path: plan.path, package: plan.package }, `${describePlan(plan)}\nUse --yes to apply.`);
      return 0;
    }
    const result = await applyPlan(plan, options);
    output(result, `${describePlan(plan)}\nApplied. Recovery record: ${result.journal}\nRestart Pi to apply the change.`);
    return 0;
  } finally {
    process.off('SIGINT', cancel);
    process.off('SIGTERM', cancel);
  }
}

try {
  process.exitCode = await main();
} catch (error) {
  console.error(cleanText(error?.message ?? error, 4000));
  process.exitCode = error?.name === 'AbortError' ? 130 : 2;
}
