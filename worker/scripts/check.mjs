// Static checks run in CI before tests: syntax of every source file, the extension manifest and
// its pinned ID, and the deploy config. Exits non-zero with a list of problems.
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');
const problems = [];

function files(dir, exts) {
  const out = [];
  for (const name of readdirSync(dir)) {
    if (name === 'node_modules' || name.startsWith('.')) continue;
    const p = join(dir, name);
    if (statSync(p).isDirectory()) out.push(...files(p, exts));
    else if (exts.some((e) => name.endsWith(e))) out.push(p);
  }
  return out;
}

for (const file of [...files(join(root, 'worker'), ['.mjs']), ...files(join(root, 'web'), ['.js']), ...files(join(root, 'extension'), ['.js'])]) {
  try {
    execFileSync(process.execPath, ['--check', file], { stdio: 'pipe' });
  } catch (error) {
    problems.push(`syntax: ${file}\n${error.stderr}`);
  }
}

// The manifest key pins the extension ID that the Worker accepts in EXTENSION_IDS.
const manifest = JSON.parse(readFileSync(join(root, 'extension', 'manifest.json'), 'utf8'));
if (manifest.manifest_version !== 3) problems.push('extension: manifest_version must be 3');
const der = Buffer.from(manifest.key ?? '', 'base64');
const extensionId = [...createHash('sha256').update(der).digest('hex').slice(0, 32)].map((h) => String.fromCharCode(97 + parseInt(h, 16))).join('');
for (const size of Object.values(manifest.icons ?? {})) {
  try {
    statSync(join(root, 'extension', size));
  } catch {
    problems.push(`extension: missing icon ${size}`);
  }
}
for (const script of manifest.content_scripts.flatMap((c) => c.js)) {
  try {
    statSync(join(root, 'extension', script));
  } catch {
    problems.push(`extension: missing content script ${script}`);
  }
}

const wrangler = JSON.parse(readFileSync(join(root, 'worker', 'wrangler.jsonc'), 'utf8').replace(/^\s*\/\/.*$/gm, ''));
for (const [name, env] of Object.entries(wrangler.env)) {
  const ids = (env.vars?.EXTENSION_IDS ?? '').split(',').map((s) => s.trim());
  if (!ids.includes(extensionId)) problems.push(`wrangler env.${name}: EXTENSION_IDS does not include the extension's ID ${extensionId}`);
  if (env.vars?.AUTH_MODE === 'local-dev') problems.push(`wrangler env.${name}: AUTH_MODE local-dev is for localhost only`);
  for (const key of ['OWNER_EMAIL', 'ACCESS_TEAM_DOMAIN', 'ACCESS_AUD']) if (!env.vars?.[key]) problems.push(`wrangler env.${name}: ${key} missing`);
  const placeholders = JSON.stringify(env).match(/REPLACE_WITH_[A-Z0-9_]+/g);
  if (placeholders && process.env.CHECK_DEPLOY === name) problems.push(`wrangler env.${name}: placeholders left: ${[...new Set(placeholders)].join(', ')}`);
}

if (problems.length) {
  console.error(problems.join('\n'));
  process.exit(1);
}
console.log(`check ok (extension ID ${extensionId})`);
