/** Location-only credential audit. Never executes repository code or prints matching content. */
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';

const patterns = [
  ['provider-token', /\bsk-[A-Za-z0-9_-]{20,}\b/g],
  ['github-token', /\b(?:gh[pousr]_[A-Za-z0-9]{30,}|github_pat_[A-Za-z0-9_]{30,})\b/g],
  ['aws-access-key', /\bAKIA[0-9A-Z]{16}\b/g],
  ['slack-token', /\bxox[abprs]-[A-Za-z0-9-]{10,}\b/g],
  ['private-key', /-----BEGIN (?:[A-Z]+ )?PRIVATE KEY-----/g],
];
// Exact synthetic fixture values only. A different token on the same line still fails.
const synthetic = new Set([
  'sk-proj-TESTKEYnotrealabcdefghijklmnopqrstuvwxyz0123456789',
  'sk-proj-SHOULDNOTIMPORTabcdefghijklmnop', 'sk-proj-SECRETVALUEabcdefghijklmnop',
  'sk-proj-abcdefghijklmnopqrstuvwxyz0123456789', 'sk-invalid-key-for-hardening-test-0000000000000000',
  'sk-test-LOGSECRET-0123456789abcdefghijklmnop',
]);
export function inspectText(text, literals = []) {
  const hits = [];
  for (const [index, line] of text.split('\n').entries()) {
    for (const [category, regex] of patterns) {
      regex.lastIndex = 0;
      for (const match of line.matchAll(regex)) {
        if (!synthetic.has(match[0])) hits.push({ line: index + 1, category });
      }
    }
    if (literals.some(value => value.length >= 12 && line.includes(value))) hits.push({ line: index + 1, category: 'configured-credential' });
  }
  return hits;
}
const git = (...args) => execFileSync('git', args, { encoding: 'utf8', maxBuffer: 32 * 1024 ** 2 });
export function scanRepository(root) {
  const previous = process.cwd(); process.chdir(root);
  try {
    const literals = [];
    if (fs.existsSync('.env')) {
      for (const line of fs.readFileSync('.env', 'utf8').split('\n')) {
        const match = line.match(/^\s*(?:OPENAI_API_KEY|OPENROUTER_API_KEY|REMOTE_API_KEY)\s*=\s*(.*?)\s*$/);
        if (match) literals.push(match[1].replace(/^(['"])(.*)\1$/, '$2'));
      }
    }
    const results = [];
    const files = git('ls-files', '--cached', '--others', '--exclude-standard', '-z').split('\0').filter(Boolean);
    for (const file of new Set(files)) {
      if (!fs.existsSync(file)) continue;
      const stat = fs.lstatSync(file);
      if (stat.isSymbolicLink()) { results.push({ path: file, category: 'symlink' }); continue; }
      if (!stat.isFile()) continue;
      if (/^(?:data\/|knowledge\/sources\/)/.test(file) && !/(?:\.gitkeep|README\.md|\.ingestignore)$/.test(file)) results.push({ path: file, category: 'runtime-data-in-release' });
      if (/(?:^|\/)\.env(?:\..*)?$/.test(file) && !file.endsWith('.env.example')) results.push({ path: file, category: 'environment-in-release' });
      for (const hit of inspectText(fs.readFileSync(file, 'utf8'), literals)) results.push({ path: file, ...hit });
    }
    for (const revision of git('rev-list', '--all').trim().split('\n').filter(Boolean)) {
      for (const file of git('ls-tree', '-r', '--name-only', '-z', revision).split('\0').filter(Boolean)) {
        for (const hit of inspectText(git('show', `${revision}:${file}`), literals)) results.push({ revision, path: file, ...hit });
      }
    }
    return results;
  } finally { process.chdir(previous); }
}
if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  try {
    const root = git('rev-parse', '--show-toplevel').trim();
    const results = scanRepository(root);
    for (const result of results) console.log(JSON.stringify(result));
    console.log(results.length ? `Credential audit failed: ${results.length} location(s).` : 'Credential audit passed (working tree and Git history).');
    process.exitCode = results.length ? 1 : 0;
  } catch { console.error('Credential audit could not complete. No matching content was printed.'); process.exitCode = 2; }
}
