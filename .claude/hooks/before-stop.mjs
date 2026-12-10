// Claude Code Stop hook: when src/, test/ or evals/ have uncommitted changes, runs the typecheck
// and the tests before Claude may finish. On failure it exits with 2, which hands the output back
// to Claude and keeps it working instead of ending its turn with a broken build.
import { execFileSync, spawnSync } from 'node:child_process';
import { resolve } from 'node:path';
import { text } from 'node:stream/consumers';

const root = process.env.CLAUDE_PROJECT_DIR ?? process.cwd();
const input = JSON.parse((await text(process.stdin)) || '{}');

// Claude is already continuing because of this hook: let it stop rather than loop forever.
if (input.stop_hook_active) process.exit(0);

let changed = '';
try {
  changed = execFileSync('git', ['status', '--porcelain', '--', 'src', 'test', 'evals'], {
    cwd: root,
    encoding: 'utf8',
  });
} catch {
  process.exit(0); // not a git checkout: nothing to compare against
}
if (changed.trim() === '') process.exit(0);

const run = (args) => spawnSync(process.execPath, args, { cwd: root, encoding: 'utf8' });
const tail = (output, lines) => output.trim().split('\n').slice(-lines).join('\n');
const fail = (what, result) => {
  process.stderr.write(
    `${what}. Fix this before finishing:\n${tail(`${result.stdout}${result.stderr}`, 60)}\n`,
  );
  process.exit(2);
};

const typecheck = run([resolve(root, 'node_modules/typescript/bin/tsc'), '--noEmit']);
if (typecheck.status !== 0) fail('The typecheck failed', typecheck);

const tests = run([resolve(root, 'node_modules/vitest/vitest.mjs'), 'run', '--reporter=dot']);
if (tests.status !== 0) fail('Tests failed', tests);
