import { readFileSync } from 'node:fs';
import { loadSdk } from './host.js';
import { cleanText } from './common.js';
import { discoverInventory, installPackage } from './inventory.js';

try {
  const request = JSON.parse(readFileSync(0, 'utf8'));
  const sdk = await loadSdk(request.host);
  const data = request.action === 'install'
    ? await installPackage(sdk, request)
    : await discoverInventory(sdk, request);
  process.stdout.write(JSON.stringify({ marker: 'pi-bisect-worker-v1', ok: true, data }) + '\n');
} catch (error) {
  process.stdout.write(JSON.stringify({
    marker: 'pi-bisect-worker-v1', ok: false, error: cleanText(error?.message ?? error, 4000),
  }) + '\n');
  process.exitCode = 1;
}
