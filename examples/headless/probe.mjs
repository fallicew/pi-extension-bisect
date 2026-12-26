import { readFileSync } from 'node:fs';

// This demo harness loads command names from JSON, not executable plugin code.
// An empty list is a valid startup trial with no plugins installed.
const plugins = JSON.parse(process.env.AGENT_HARNESS_PLUGINS_JSON);
const registered = new Set();
for (const path of plugins) {
  const plugin = JSON.parse(readFileSync(path, 'utf8'));
  for (const name of plugin.commands) {
    if (registered.has(name)) {
      console.error(`Duplicate command: ${name}`);
      process.exitCode = 1;
    }
    registered.add(name);
  }
}
