import { forwardPrivateResponse } from './proxy.mjs';
import http from 'node:http';
import net from 'node:net';
import fs from 'node:fs/promises';
import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { unloadInference } from './inference.mjs';
import { Sessions, validPassword, passwordRecord, verifyPassword, allowedHost, sameOrigin, sessionToken, sessionCookieName, readPasswordBody } from './auth.mjs';

const cipher = '/vault/cipher', mount = '/run/private';
const sessions = new Sessions();
const cookieName = sessionCookieName(process.env.SECURE_INSTANCE);
let stage = 'idle';
let state = 'locked', verifier, fuse, postgres, app, busy = false, lastActivity = Date.now(), stopping = false;
const sockets = new Set();
const lockEvents = new Set();
const sleep = ms => new Promise(r => setTimeout(r, ms));
// No child output is ever sent to Docker logs: init prints a recovery key, models/DB errors may echo content.
const child = (cmd, args, opts = {}) => spawn(cmd, args, { stdio: ['pipe', 'ignore', 'ignore'], ...opts });
async function run(cmd, args, { input, ...opts } = {}) {
  const p = child(cmd, args, opts);
  const done = new Promise((resolve, reject) => { p.once('error', reject); p.once('exit', code => code === 0 ? resolve() : reject(new Error(`Private runtime command ${cmd} exited ${code}`))); });
  p.stdin.on('error', () => {}); p.stdin.end(input);
  await done;
}
function asUser(name, command, args = [], opts = {}) {
  return child('setpriv', ['--reuid', name, '--regid', name, '--init-groups', '--bounding-set=-all', '--inh-caps=-all', '--ambient-caps=-all', '--no-new-privs', command, ...args], opts);
}
async function waitChild(p) {
  await new Promise((resolve, reject) => { p.once('error', reject); p.once('exit', code => code === 0 ? resolve() : reject(new Error('Private runtime operation failed'))); });
}
async function mounted() {
  return (await fs.readFile('/proc/self/mountinfo', 'utf8')).split('\n').some(l => l.split(' ')[4] === mount && / - fuse\.gocryptfs /.test(l));
}
async function initialized() { try { await fs.access(`${cipher}/gocryptfs.conf`); return true; } catch { return false; } }
async function stop(p, signal = 'SIGTERM', timeout = 15000) {
  if (!p || p.exitCode !== null || p.signalCode) return;
  p.kill(signal);
  await Promise.race([new Promise(r => p.once('exit', r)), sleep(timeout)]);
  if (p.exitCode === null && !p.signalCode) { p.kill('SIGKILL'); await new Promise(r => p.once('exit', r)); }
}
async function lock() {
  stage = 'lock-stop';
  state = 'locking'; sessions.clear(); verifier = undefined;
  for (const response of lockEvents) response.write('data: locking\n\n');
  for (const s of sockets) s.destroy(); sockets.clear();
  await stop(app); app = undefined;
  // SIGINT = Postgres fast shutdown: rollback active tx, checkpoint, fsync, exit.
  await stop(postgres, 'SIGINT', 25000); postgres = undefined;
  let inferenceClean = process.env.AI_PROVIDER !== 'ollama';
  if (!inferenceClean) {
    try { await unloadInference(process.env.OLLAMA_BASE_URL); inferenceClean = true; }
    catch { /* Still revoke access and unmount below, then fail closed without claiming full cleanup. */ }
  }
  stage = 'lock-unmount';
  if (await mounted()) {
    // Child exit and FUSE release callbacks can race; retry a busy unmount without lazy-unmounting or claiming success.
    let removed = false;
    for (let n = 0; n < 30; n++) {
      try { await run('umount', [mount]); removed = true; break; }
      catch { await sleep(100); }
    }
    if (!removed) throw new Error('Vault unmount failed');
  }
  stage = 'lock-fuse-stop';
  await stop(fuse); fuse = undefined;
  if (await mounted()) throw new Error('Vault still mounted');
  if (!inferenceClean) throw new Error('Inference cleanup could not be confirmed');
  state = 'locked';
  for (const response of lockEvents) response.end('data: locked\n\n');
  lockEvents.clear();
}
async function withPassword(password, fn) {
  const path = `/tmp/vault-password-${randomBytes(24).toString('hex')}.sock`;
  let served = false;
  const server = net.createServer(socket => {
    if (served) return socket.destroy();
    served = true; socket.end(password + '\n');
  });
  await new Promise((resolve, reject) => { server.once('error', reject); server.listen(path, resolve); });
  await fs.chmod(path, 0o600);
  try { return await fn(`node /secure/password-helper.mjs ${path}`); }
  finally { server.close(); await fs.unlink(path).catch(() => {}); }
}
async function startRuntime(password, setup) {
  stage = 'initialize';
  if (setup) {
    if (await initialized()) throw new Error('Already initialized');
    const entries = await fs.readdir(cipher);
    if (entries.length) throw new Error('Nonempty vault without configuration; restore it rather than reinitializing');
    await withPassword(password, extpass => run('gocryptfs', ['-q', '-init', '-extpass', extpass, cipher]));
  }
  stage = 'mount';
  await withPassword(password, async extpass => {
    fuse = child('gocryptfs', ['-q', '-fg', '-allow_other', '-ko', 'default_permissions', '-extpass', extpass, cipher, mount]);
    fuse.stdin.end();
    for (let n = 0; n < 200 && !await mounted(); n++) { if (fuse.exitCode !== null || fuse.signalCode) throw new Error('Unlock failed'); await sleep(50); }
    if (!await mounted()) throw new Error('Unlock failed');
  });
  fuse.on('exit', () => { if (state === 'unlocked') void lock().catch(() => process.exit(1)); });
  stage = 'vault-layout';
  await fs.chmod(mount, 0o755);
  for (const folder of ['data', 'knowledge']) { await fs.mkdir(`${mount}/${folder}`, { recursive: true, mode: 0o700 }); await fs.chown(`${mount}/${folder}`, 1000, 1000); }
  // Verifier is encrypted in the vault, never persisted alongside the password-wrapped filesystem key.
  const authPath = `${mount}/auth.json`;
  try { verifier = JSON.parse(await fs.readFile(authPath, 'utf8')); if (!await verifyPassword(password, verifier)) throw new Error('Password mismatch'); }
  catch (e) { if (e.code !== 'ENOENT') throw e; verifier = await passwordRecord(password); await fs.writeFile(authPath, JSON.stringify(verifier), { mode: 0o600, flag: 'wx' }); }
  stage = 'database-init';
  const pg = `${mount}/postgres`;
  try { await fs.access(`${pg}/PG_VERSION`); } catch {
    await fs.mkdir(pg, { mode: 0o700 });
    // Resolve distro-specific postgres UID via chown utility; no host files are involved.
    await run('chown', ['postgres:postgres', pg]);
    await waitChild(asUser('postgres', 'initdb', ['-D', pg, '--auth-local=peer', '--auth-host=reject', '--no-locale', '--encoding=UTF8']));
  }
  // Peer authentication binds each database role to its OS identity. The app cannot impersonate postgres.
  await fs.writeFile(`${pg}/pg_hba.conf`, 'local all postgres peer\nlocal wellbeing wellbeing peer map=appmap\nlocal all all reject\n', { mode: 0o600 });
  await fs.writeFile(`${pg}/pg_ident.conf`, 'appmap app wellbeing\n', { mode: 0o600 });
  await run('chown', ['postgres:postgres', `${pg}/pg_hba.conf`, `${pg}/pg_ident.conf`]);
  stage = 'database-start';
  postgres = asUser('postgres', 'postgres', ['-D', pg, '-c', 'listen_addresses=', '-c', 'unix_socket_directories=/run/postgresql', '-c', 'shared_buffers=128MB', '-c', 'max_connections=30', '-c', 'logging_collector=off', '-c', 'log_statement=none']);
  postgres.on('exit', () => { if (state === 'unlocked') void lock().catch(() => process.exit(1)); });
  let ready = false;
  for (let n = 0; n < 100; n++) { try { await waitChild(asUser('postgres', 'pg_isready', ['-h', '/run/postgresql', '-U', 'postgres'])); ready = true; break; } catch { await sleep(100); } }
  if (!ready) throw new Error('Database failed to start');
  // Role/database creation is idempotent. Only the postgres OS user can perform database administration.
  await waitChild(asUser('postgres', 'psql', ['-h', '/run/postgresql', '-U', 'postgres', '-v', 'ON_ERROR_STOP=1', '-c', "DO $$ BEGIN IF NOT EXISTS (SELECT FROM pg_roles WHERE rolname='wellbeing') THEN CREATE ROLE wellbeing LOGIN NOSUPERUSER; END IF; END $$;"]));
  await waitChild(asUser('postgres', 'psql', ['-h', '/run/postgresql', '-U', 'postgres', '-tAc', "SELECT 1 FROM pg_database WHERE datname='wellbeing'", '-o', '/tmp/db-exists']));
  if (!(await fs.readFile('/tmp/db-exists', 'utf8')).trim()) await waitChild(asUser('postgres', 'createdb', ['-h', '/run/postgresql', '-U', 'postgres', '-O', 'wellbeing', 'wellbeing']));
  // Never elevate the app role, even during bootstrap: persisted triggers could exploit later elevation.
  await waitChild(asUser('postgres', 'psql', ['-h', '/run/postgresql', '-U', 'postgres', '-v', 'ON_ERROR_STOP=1', '-c', 'ALTER ROLE wellbeing NOSUPERUSER NOCREATEROLE NOCREATEDB NOREPLICATION NOBYPASSRLS']));
  await waitChild(asUser('postgres', 'psql', ['-h', '/run/postgresql', '-U', 'postgres', '-d', 'wellbeing', '-v', 'ON_ERROR_STOP=1', '-c', 'CREATE EXTENSION IF NOT EXISTS vector; CREATE EXTENSION IF NOT EXISTS pgcrypto;']));
  stage = 'app-bootstrap';
  await waitChild(asUser('app', '/app/node_modules/.bin/tsx', ['scripts/bootstrap.ts'], { cwd: '/app' }));
  stage = 'app-start';
  app = asUser('app', 'node', ['/app/node_modules/next/dist/bin/next', 'start', '-H', '127.0.0.1', '-p', '3001'], { cwd: '/app' });
  app.on('exit', () => { if (state === 'unlocked') void lock().catch(() => process.exit(1)); });
  for (let n = 0; n < 200; n++) {
    try { const r = await fetch('http://127.0.0.1:3001/api/health', { signal: AbortSignal.timeout(1000) }); if (r.ok) { state = 'unlocked'; lastActivity = Date.now(); return; } } catch { /* wait */ }
    if (app.exitCode !== null || app.signalCode) throw new Error('App failed to start');
    await sleep(100);
  }
  throw new Error('App failed to start');
}
function headers(res) { res.setHeader('Cache-Control', 'no-store, max-age=0'); res.setHeader('Pragma', 'no-cache'); res.setHeader('X-Content-Type-Options', 'nosniff'); res.setHeader('Referrer-Policy', 'no-referrer'); res.setHeader('X-Frame-Options', 'DENY'); }
function json(res, code, data) { res.writeHead(code, { 'content-type': 'application/json' }); res.end(JSON.stringify(data)); }
const loginHtml = await fs.readFile('/secure/login.html');
const loginJs = await fs.readFile('/secure/login.js');
let attempts = [], failedUntil = 0;
const server = http.createServer(async (req, res) => {
  headers(res);
  try {
    if (!allowedHost(req.headers.host) || req.url?.startsWith('http') || req.headers['sec-fetch-site'] === 'cross-site') return json(res, 403, { error: 'Local same-origin access required.' });
    const path = new URL(req.url, 'http://localhost').pathname;
    if (path === '/_vault/health' && req.method === 'GET') return json(res, 200, { ok: true });
    if (path === '/_vault/status' && req.method === 'GET') return json(res, 200, { initialized: await initialized(), state, ...(process.env.SECURE_INSTANCE_NAME ? { instance: process.env.SECURE_INSTANCE_NAME.slice(0, 32) } : {}) });
    if (path === '/_vault/login.js' && req.method === 'GET') { res.writeHead(200, { 'content-type': 'application/javascript' }); return res.end(loginJs); }
    if (path === '/_vault/login' && req.method === 'GET') {
      res.setHeader('Content-Security-Policy', "default-src 'self'; script-src 'self'; style-src 'unsafe-inline'; frame-ancestors 'none'; form-action 'self'");
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' }); return res.end(loginHtml);
    }
    if (['/_vault/setup', '/_vault/login'].includes(path) && req.method === 'POST') {
      if (!sameOrigin(req)) return json(res, 403, { error: 'Same-origin request required.' });
      const now = Date.now(); attempts = attempts.filter(t => now - t < 60_000);
      if (failedUntil > now || attempts.length >= 5) return json(res, 429, { error: 'Too many attempts. Wait a minute.' });
      if (busy) return json(res, 409, { error: 'Vault is changing state. Please wait.' });
      attempts.push(now); busy = true;
      try {
        const { password } = await readPasswordBody(req);
        if (!validPassword(password)) return json(res, 400, { error: 'Use 12–256 characters, without newlines.' });
        const setup = path === '/_vault/setup';
        if (setup && await initialized()) return json(res, 409, { error: 'Vault already exists. Sign in with its password.' });
        if (!setup && !await initialized()) return json(res, 409, { error: 'Set up the vault first.' });
        if (state === 'unlocked') {
          if (!await verifyPassword(password, verifier)) { failedUntil = Date.now() + 1000; return json(res, 401, { error: 'Incorrect password.' }); }
        } else if (state === 'locked') {
          state = setup ? 'initializing' : 'unlocking';
          try { await startRuntime(password, setup); }
          catch { console.error(`[vault] Unlock failed at ${stage}; no private output logged.`); await lock(); failedUntil = Date.now() + 1000; return json(res, 401, { error: 'Unable to unlock. Check the password and the local runtime configuration.' }); }
        } else return json(res, 409, { error: 'Vault is changing state. Please wait.' });
        attempts = []; lastActivity = Date.now();
        res.setHeader('Set-Cookie', `${cookieName}=${sessions.issue()}; HttpOnly; SameSite=Strict; Path=/`);
        return json(res, 200, { ok: true });
      } finally { busy = false; }
    }
    const requestToken = sessionToken(req.headers.cookie, cookieName);
    const authorized = state === 'unlocked' && sessions.check(requestToken, !['/_vault/session', '/_vault/events'].includes(path));
    if (!authorized) {
      if (path.startsWith('/api/') || path.startsWith('/_vault/')) return json(res, 401, { error: 'Sign in to unlock your private data.' });
      res.writeHead(303, { Location: '/_vault/login' }); return res.end();
    }
    if (!['GET', 'HEAD', 'OPTIONS'].includes(req.method) && !sameOrigin(req)) return json(res, 403, { error: 'Same-origin request required.' });
    if (path === '/_vault/session' && req.method === 'GET') return json(res, 200, { ok: true });
    if (path === '/_vault/events' && req.method === 'GET') {
      if (lockEvents.size >= 64) return json(res, 429, { error: 'Too many private views.' });
      res.writeHead(200, { 'content-type': 'text/event-stream', 'x-accel-buffering': 'no' });
      res.write(': connected\n\n'); lockEvents.add(res);
      const token = sessionToken(req.headers.cookie, cookieName);
      const heartbeat = setInterval(() => {
        if (!sessions.check(token, false)) res.end('data: session-expired\n\n');
        else res.write(': heartbeat\n\n');
      }, 10000);
      res.on('close', () => { clearInterval(heartbeat); lockEvents.delete(res); });
      return;
    }
    lastActivity = Date.now();
    if (path === '/_vault/lock' && req.method === 'POST') {
      if (busy) return json(res, 409, { error: 'Vault is busy.' });
      busy = true;
      try { await lock(); res.setHeader('Set-Cookie', `${cookieName}=; HttpOnly; SameSite=Strict; Path=/; Max-Age=0`); res.setHeader('Clear-Site-Data', '"cache", "storage"'); return json(res, 200, { ok: true }); }
      finally { busy = false; }
    }
    if (path.startsWith('/_vault/')) return json(res, 404, { error: 'Not found.' });
    // Raw export/download would leave a plaintext ZIP in the user's downloads. Keep automatic backups inside the vault.
    if (decodeURIComponent(path).replace(/\/+$/, '') === '/api/export') return json(res, 403, { error: 'Plaintext export is disabled in secure mode. Back up the locked ciphertext volume instead.' });
    const clean = Object.fromEntries(Object.entries(req.headers).filter(([k]) => !k.startsWith('x-') && !['cookie', 'connection', 'upgrade'].includes(k)));
    const upstream = http.request({ host: '127.0.0.1', port: 3001, path: req.url, method: req.method, headers: clean }, response => {
      if (state !== 'unlocked' || !sessions.check(requestToken)) { response.destroy(); res.destroy(); return; }
      res.writeHead(response.statusCode, { ...response.headers, 'cache-control': 'no-store, max-age=0' });
      forwardPrivateResponse(response, res, {
        authorize: () => state === 'unlocked' && sessions.check(requestToken),
        onActivity: () => { lastActivity = Date.now(); },
      });
    });
    sockets.add(upstream); upstream.on('close', () => sockets.delete(upstream)); req.on('aborted', () => upstream.destroy());
    upstream.on('error', () => { if (!res.headersSent) json(res, 503, { error: 'Private runtime unavailable.' }); else res.destroy(); });
    res.on('close', () => upstream.destroy()); req.pipe(upstream);
  } catch (e) { console.error(`[vault] Operation failed at ${stage} (${e?.code ?? 'operation'}).`); if (!res.headersSent) json(res, 400, { error: 'Request could not be processed.' }); else res.destroy(); }
});
server.on('upgrade', (_req, socket) => socket.destroy());
server.requestTimeout = 240_000; server.headersTimeout = 15000;
await fs.mkdir(cipher, { recursive: true, mode: 0o700 });
// Directory creation alone does not unlock: startup always waits for a browser password.
server.listen(8080, '0.0.0.0', () => console.log('[vault] Locked; sign in on the configured loopback port.'));
const watcher = setInterval(async () => {
  if (state !== 'unlocked' || busy) return;
  if (!await mounted() || Date.now() - lastActivity > 15 * 60_000) {
    busy = true; try { await lock(); } catch { process.exit(1); } finally { busy = false; }
  }
}, 5000); watcher.unref();
for (const signal of ['SIGINT', 'SIGTERM']) process.on(signal, async () => {
  if (stopping) return; stopping = true; state = 'locking'; sessions.clear(); server.close();
  try { await lock(); process.exit(0); } catch { process.exit(1); }
});
