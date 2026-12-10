// Claude Code PostToolUse hook (Edit|Write): formats the edited file with Prettier and lints it
// with ESLint. On lint errors it exits with 2, which hands the report back to Claude to fix.
import { execFileSync } from 'node:child_process';
import { extname, relative, resolve } from 'node:path';
import { text } from 'node:stream/consumers';

const FORMAT = new Set(['.ts', '.js', '.mjs', '.json', '.md', '.yml', '.yaml']);
const LINT = new Set(['.ts', '.js', '.mjs']);
const SKIP = ['node_modules', 'dist', 'coverage', 'test/fixtures', 'evals/results'];

const root = process.env.CLAUDE_PROJECT_DIR ?? process.cwd();
const input = JSON.parse((await text(process.stdin)) || '{}');
const file = input.tool_input?.file_path;
if (typeof file !== 'string') process.exit(0);

const path = resolve(root, file);
const rel = relative(root, path).split('\\').join('/');
if (rel.startsWith('..') || SKIP.some((dir) => rel === dir || rel.startsWith(`${dir}/`))) {
  process.exit(0);
}

// Run the CLIs through node itself so the hook works the same on macOS, Linux and Windows.
const cli = (pkg, bin) => resolve(root, 'node_modules', pkg, bin);
const ext = extname(path);

if (FORMAT.has(ext)) {
  try {
    execFileSync(
      process.execPath,
      [cli('prettier', 'bin/prettier.cjs'), '--write', '--log-level', 'warn', path],
      {
        cwd: root,
        stdio: ['ignore', 'ignore', 'pipe'],
      },
    );
  } catch {
    // A file Prettier can't parse yet: ESLint or the typecheck will report the real problem.
  }
}

if (LINT.has(ext)) {
  try {
    execFileSync(process.execPath, [cli('eslint', 'bin/eslint.js'), '--max-warnings', '0', path], {
      cwd: root,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
  } catch (error) {
    const report = `${error.stdout ?? ''}${error.stderr ?? ''}`.trim();
    process.stderr.write(
      `ESLint found problems in ${rel}. Fix them before moving on:\n${report.slice(0, 4000)}\n`,
    );
    process.exit(2);
  }
}
