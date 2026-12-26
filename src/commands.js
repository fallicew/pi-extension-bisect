import { parseArgs } from 'node:util';
import { DEFAULT_MAX_RUNS, DEFAULT_TIMEOUT_MS, PACKAGE_NAME, absolutePath, positiveInteger } from './common.js';

export const ACTIONS = ['list', 'run', 'profile', 'check', 'replay', 'disable', 'rollback', 'undo', 'help'];
const VALUE_OPTIONS = {
  extension: { type: 'string', short: 'e', multiple: true },
  only: { type: 'boolean' },
  'no-mcp': { type: 'boolean' },
  'timeout-ms': { type: 'string' },
  repeats: { type: 'string' },
  'max-runs': { type: 'string' },
  match: { type: 'string' },
  workspace: { type: 'string' },
  out: { type: 'string' },
  help: { type: 'boolean', short: 'h' },
};

export function parseCommand(argv, cli = false) {
  const options = cli ? {
    ...VALUE_OPTIONS,
    cwd: { type: 'string' },
    'agent-dir': { type: 'string' },
    'pi-root': { type: 'string' },
    'harness-adapter': { type: 'string' },
    'trust-project': { type: 'boolean' },
    'ignore-project': { type: 'boolean' },
    yes: { type: 'boolean', short: 'y' },
    json: { type: 'boolean' },
    jsonl: { type: 'boolean' },
    version: { type: 'boolean', short: 'v' },
  } : VALUE_OPTIONS;
  const { values, positionals } = parseArgs({ args: argv, options, allowPositionals: true, strict: true });
  let action = positionals[0] || (cli ? 'help' : 'menu');
  if (values.help) action = 'help';
  if (values.version) action = 'version';
  if (action === 'bisect') action = 'run';
  if (![...ACTIONS, 'menu', 'version'].includes(action) || (action === 'menu' && cli)) {
    throw new Error(`Unknown command ${action}. Use help for available commands.`);
  }
  if (values['trust-project'] && values['ignore-project']) throw new Error('Choose one project-trust option.');
  if (values.json && values.jsonl) throw new Error('Choose either --json or --jsonl.');
  for (const key of ['harness-adapter', 'pi-root']) {
    if (values[key] !== undefined && !values[key].trim()) throw new Error(`--${key} requires a non-empty path.`);
  }
  if (values['harness-adapter'] && values['pi-root']) throw new Error('Choose either --harness-adapter or --pi-root.');
  if (values.workspace && !['scratch', 'project'].includes(values.workspace)) {
    throw new Error('Workspace must be scratch or project.');
  }
  const args = positionals.slice(1);
  const arity = { list: 0, replay: 1, disable: 1, rollback: 2, undo: 1, menu: 0 };
  const acceptsEmpty = !cli && args.length === 0 && ['replay', 'disable', 'rollback', 'undo'].includes(action);
  if (Object.hasOwn(arity, action) && args.length !== arity[action] && !acceptsEmpty) {
    throw new Error(`${action} expects ${arity[action]} argument(s). Use help.`);
  }
  if (values.only && ['disable', 'rollback', 'undo'].includes(action)) {
    throw new Error('Repair commands operate on configured extensions.');
  }
  const timeoutMs = values['timeout-ms'] === undefined ? undefined
    : positiveInteger(values['timeout-ms'], '--timeout-ms', 250, 300_000);
  const maxRuns = values['max-runs'] === undefined ? DEFAULT_MAX_RUNS
    : positiveInteger(values['max-runs'], '--max-runs', 1, 1000);
  const repeats = values.repeats === undefined ? undefined : positiveInteger(values.repeats, '--repeats', 1, 10);
  if (values.match !== undefined && !values.match.trim()) throw new Error('--match must contain a non-empty error fragment.');
  return {
    action, args, values,
    request: {
      ...(values.extension ? { extensions: values.extension } : {}),
      ...(values.only ? { only: true } : {}),
      ...(values['no-mcp'] ? { noMcp: true } : {}),
      ...(values['trust-project'] ? { projectTrusted: true } : values['ignore-project'] ? { projectTrusted: false } : {}),
    },
    options: { timeoutMs, maxRuns, repeats, match: values.match, workspace: values.workspace, out: values.out },
  };
}

// The Pi command handler receives one string. Preserve Windows backslashes and
// allow quoted paths and multiword diagnostic error fragments.
export function splitCommand(text) {
  const args = [];
  let word = '';
  let quote = null;
  let started = false;
  for (let index = 0; index < text.length; index++) {
    const char = text[index];
    if (quote) {
      if (char === quote) quote = null;
      else word += char;
      started = true;
    } else if (char === '"' || char === "'") {
      quote = char;
      started = true;
    } else if (/\s/.test(char)) {
      if (started) args.push(word);
      word = '';
      started = false;
    } else {
      word += char;
      started = true;
    }
  }
  if (quote) throw new Error('Unclosed quote in command.');
  if (started) args.push(word);
  return args;
}

export function diagnosticOptions(options, cwd) {
  return {
    ...options,
    timeoutMs: options.timeoutMs ?? DEFAULT_TIMEOUT_MS,
    workspace: options.workspace || 'scratch',
    ...(options.out ? { out: absolutePath(options.out, cwd) } : {}),
  };
}

export function helpText(prefix = PACKAGE_NAME, cli = true) {
  const common = [
    ...(cli ? ['Agent Harness Bisect — diagnose plugin startup failures in TUI, GUI, and headless harnesses.', '', 'Diagnostics'] : []),
    `${prefix} list`,
    `${prefix} run [plugin IDs] [--match "error fragment"]`,
    `${prefix} profile [plugin IDs]`,
    `${prefix} check [plugin IDs]`,
    `${prefix} replay <repro.json>`,
    '',
    cli ? 'Pi-only repair commands' : 'Repair commands',
    `${prefix} disable <plugin ID>`,
    `${prefix} rollback <plugin ID> <exact npm version>`,
    `${prefix} undo <repair.json>`,
    '',
    'Probe options',
    '  --timeout-ms N      Per-process deadline (default 20000)',
    '  --repeats N         Repeated probes (run: 2, profile: 3, check: 1)',
    '  --max-runs N        Maximum number of probes (default 120)',
    '  --workspace MODE    scratch (default) or project',
    cli ? '  --extension, -e P   Plugin path (repeatable); overrides adapter plugins'
        : '  --extension, -e P   Add a Pi extension source (repeatable)',
    '  --only              Limit Pi discovery to explicit sources',
    '  --no-mcp            Omit the built-in Pi MCP extension',
    '  --out DIR           Override the local report directory',
  ];
  if (cli) common.push('', 'CLI options',
    '  --cwd DIR           Project directory',
    '  --harness-adapter F Use a trusted adapter JSON instead of auto-detection',
    '  --agent-dir DIR     Base directory for reports, or Pi configuration profile',
    '  --pi-root DIR       Select an installed Pi package instead of an adapter',
    '  --trust-project     Include Pi project resources for this invocation',
    '  --ignore-project    Omit Pi project resources',
    '  --json              Print one structured JSON result',
    '  --jsonl             Stream progress and final result as JSON Lines (GUI/TUI clients)',
    '  --yes, -y           Apply Pi repair or undo (default is preview)',
    '  --version, -v       Show the installed version',
    '  --help, -h          Show this help');
  return common.join('\n');
}
