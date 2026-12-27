import { spawnSync } from 'node:child_process';
import { root, suites, suitePaths, validateSuites } from './server-test-suites.js';

const mode = process.argv[2] ?? 'unit';
try {
  validateSuites();
  if (mode === 'check') {
    console.log(Object.entries(suites).map(([runner, files]) => `${runner}=${files.length}`).join(', '));
  } else if (mode === 'unit' || mode === 'offline') {
    const files = ['extension/test/*.test.js', ...suitePaths('offline'), ...(mode === 'unit' ? suitePaths('sqlite') : [])];
    const child = spawnSync(process.execPath, ['--test', ...files], { cwd: root, stdio: 'inherit' });
    if (child.error) throw child.error;
    process.exitCode = child.status ?? 1;
  } else {
    throw new Error(`Unknown test runner mode: ${mode}`);
  }
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
}
