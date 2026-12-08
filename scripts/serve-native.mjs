// Production host runtime, with loopback-only supporting services from compose.host.yml.
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export function nativeEnvironment(source) {
  const env = { ...source };
  const port = env.APP_PORT || '3000';
  if (!/^\d+$/.test(port) || Number(port) < 1 || Number(port) > 65535) throw Error('APP_PORT must be a valid TCP port');
  if (!env.DATABASE_URL) {
    if (!env.PW_DB_PASSWORD) throw Error('Set PW_DB_PASSWORD in the private .env file, or set DATABASE_URL explicitly');
    env.DATABASE_URL = `postgres://wellbeing:${encodeURIComponent(env.PW_DB_PASSWORD)}@127.0.0.1:5433/wellbeing`;
  }
  env.APP_PORT = port;
  env.SEARXNG_URL ||= 'http://127.0.0.1:8888';
  env.NEXT_TELEMETRY_DISABLED = '1';
  return env;
}

export function loadNativeFiles(root) {
  // Match Next production precedence while retaining literal data parsing.
  const files = ['.env.production.local', '.env.local', '.env.production', '.env']
    .map(name => path.join(root, name)).filter(file => {
      let info;
      try { info = fs.lstatSync(file); }
      catch (error) { if (error.code === 'ENOENT') return false; throw error; }
      if (info.isSymbolicLink()) throw Error('Refusing a symlinked environment file');
      if (!info.isFile()) throw Error('Expected a regular environment file');
      return true;
    });
  for (const file of files) process.loadEnvFile(file);
}

function child(args, env) {
  return new Promise((resolve, reject) => {
    const processChild = spawn(process.execPath, args, { env, stdio: 'inherit' });
    const stop = signal => processChild.kill(signal);
    const term = () => stop('SIGTERM');
    const interrupt = () => stop('SIGINT');
    process.on('SIGTERM', term);
    process.on('SIGINT', interrupt);
    const cleanup = () => {
      process.off('SIGTERM', term);
      process.off('SIGINT', interrupt);
    };
    processChild.once('error', error => { cleanup(); reject(error); });
    processChild.once('exit', code => { cleanup(); resolve(code ?? 1); });
  });
}

async function main() {
  const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
  process.chdir(root);
  loadNativeFiles(root);
  const env = nativeEnvironment(process.env);
  const migrated = await child(['--import', 'tsx', 'scripts/migrate.ts'], env);
  if (migrated !== 0) return migrated;
  return child(['node_modules/next/dist/bin/next', 'start', '--hostname', '127.0.0.1', '--port', env.APP_PORT], env);
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().then(code => { process.exitCode = code; }).catch(() => {
    console.error('Native startup failed. Check the private configuration, supporting services and production build.');
    process.exitCode = 1;
  });
}
