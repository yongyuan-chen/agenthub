import { build } from 'esbuild';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

// Content hash (not the tarball's own bytes — tar embeds mtimes, which would
// change on every build even with zero code changes) of everything shipped
// to nodes, so the executor's self-updater only restarts when the code it
// actually runs has changed.
function hashTree(root, relPaths) {
  const hash = createHash('sha256');
  const files = [];
  const walk = (rel) => {
    const abs = path.join(root, rel);
    const st = fs.statSync(abs);
    if (st.isDirectory()) {
      for (const entry of fs.readdirSync(abs).sort()) walk(path.join(rel, entry));
    } else {
      files.push(rel);
    }
  };
  for (const rp of relPaths) walk(rp);
  for (const f of files.sort()) {
    hash.update(f);
    hash.update(fs.readFileSync(path.join(root, f)));
  }
  return hash.digest('hex');
}

const outdir = 'dist';
fs.rmSync(outdir, { recursive: true, force: true });
fs.mkdirSync(outdir, { recursive: true });

// The agents SDK and its React hooks live in the repo-root node_modules while
// the app's own React lives here, so npm resolved a second React copy up there
// as a peer. Two copies means two hook dispatchers, and every SDK hook throws
// "Cannot read properties of null (reading 'useMemo')" at runtime. Pinning
// both packages to this one copy is the standard dedupe; esbuild rewrites
// subpaths (react/jsx-runtime) along with the bare package name.
const dedupe = ['react', 'react-dom'];
const alias = Object.fromEntries(dedupe.map(pkg => [pkg, path.resolve('node_modules', pkg)]));

// ESM + splitting rather than a single IIFE: the file browser's editor
// (CodeMirror) is ~300KB and most sessions never open a file, so it is
// dynamically imported and esbuild emits it as a separate chunk that only
// loads on first use. Splitting requires format:'esm', which is why
// index.html loads app.js with type="module".
await build({
  entryPoints: ['src/main.jsx'],
  bundle: true,
  minify: true,
  format: 'esm',
  splitting: true,
  jsx: 'automatic',
  alias,
  outdir,
  entryNames: 'app',
  chunkNames: 'chunk-[hash]',
  define: { 'process.env.NODE_ENV': '"production"' },
  // .css as text: xterm's stylesheet rides in the terminal's lazy chunk and is
  // injected on first open (terminal.jsx), not shipped to every page load.
  loader: { '.js': 'jsx', '.css': 'text' },
  logLevel: 'info',
});

for (const f of fs.readdirSync('public')) {
  fs.copyFileSync(path.join('public', f), path.join(outdir, f));
}

// Bundle the executor + node-enrollment scripts so /install.sh (served as a
// static asset) can pull down everything a new server needs in one curl|bash.
const repoRoot = path.resolve('../..');
// packages/shared is not optional: the executor imports it directly
// (protocol constants, ulid, the state machine) via ../../shared/*.mjs, so a
// tarball without it produces a node that dies on boot with ERR_MODULE_NOT_
// FOUND. It went unnoticed for a long time only because the executor's
// *entrypoint* chain happened not to reach it — the moment cloudlink.mjs
// imported a protocol constant, every self-updating node broke at once.
// Hashed as well as shipped, so a shared-only change still produces a new
// VERSION and actually reaches nodes.
const NODE_PATHS = [
  'packages/executor',
  'packages/shared',
  'deploy/setup-node.sh',
  'deploy/com.agenthub.executor.plist.template',
  'deploy/agenthub-executor.service',
  'deploy/setup-node.ps1',
  'deploy/agenthub-executor-loop.bat.template',
];
const version = hashTree(repoRoot, NODE_PATHS);
const versionTmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agenthub-version-'));
fs.writeFileSync(path.join(versionTmpDir, 'VERSION'), version);

execFileSync('tar', [
  '--exclude', '.claude',
  '-czf', path.join(path.resolve(outdir), 'agenthub-node.tar.gz'),
  '-C', repoRoot, ...NODE_PATHS,
  '-C', versionTmpDir, 'VERSION',
]);
fs.rmSync(versionTmpDir, { recursive: true, force: true });
fs.writeFileSync(path.join(outdir, 'agenthub-node.version'), version);

console.log('web build complete ->', outdir, `(node version ${version.slice(0, 12)})`);
