// Simulated npm command for an isolated, deterministic package-manager test.
// It writes only inside the --prefix supplied by Pi's test configuration.
import { mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';

const args = process.argv.slice(2);
if (args.join(' ') === 'root -g') {
  console.log(join(process.cwd(), 'unused-global-packages'));
  process.exit(0);
}
const spec = args[1];
const match = /^(fixture-package)@(0\.9\.0|1\.0\.0|2\.0\.0)$/.exec(spec || '');
const root = args[args.indexOf('--prefix') + 1];
if (args[0] !== 'install' || args.indexOf('--prefix') < 0 || !match) {
  console.error('Unsupported test install');
  process.exit(2);
}
const [, name, version] = match;
const target = join(root, 'node_modules', name);
if (version === '0.9.0') {
  rmSync(join(target, 'extensions', 'a.ts'), { force: true });
  console.error('Simulated failure after partially modifying the installation');
  process.exit(2);
}
mkdirSync(join(target, 'extensions'), { recursive: true });
writeFileSync(join(target, 'package.json'), JSON.stringify({ name, version, type: 'module',
  pi: { extensions: ['extensions/a.ts', 'extensions/b.ts'], skills: ['skills'] } }));
for (const file of ['a.ts', 'b.ts']) {
  writeFileSync(join(target, 'extensions', file), 'export default function () {}\n');
}
