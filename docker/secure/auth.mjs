import { randomBytes, scrypt as scryptCallback, timingSafeEqual, createHash } from 'node:crypto';
import { promisify } from 'node:util';
const scrypt = promisify(scryptCallback);
export function validPassword(password) {
  return typeof password === 'string' && password.length >= 12 && password.length <= 256 && !/[\r\n\0]/.test(password);
}
export async function passwordRecord(password, salt = randomBytes(32).toString('hex')) {
  return { version: 1, salt, hash: Buffer.from(await scrypt(password, salt, 32, { N: 32768, r: 8, p: 1, maxmem: 64 * 1024 * 1024 })).toString('hex') };
}
export async function verifyPassword(password, record) {
  if (!validPassword(password) || record?.version !== 1 || !/^[a-f0-9]{64}$/.test(record.salt) || !/^[a-f0-9]{64}$/.test(record.hash)) return false;
  const actual = await passwordRecord(password, record.salt);
  return timingSafeEqual(Buffer.from(actual.hash, 'hex'), Buffer.from(record.hash, 'hex'));
}
export class Sessions {
  constructor({ idleMs = 15 * 60_000, absoluteMs = 8 * 3600_000, now = Date.now } = {}) { this.records = new Map(); Object.assign(this, { idleMs, absoluteMs, now }); }
  issue() { const token = randomBytes(32).toString('hex'); this.records.set(this.key(token), { at: this.now(), born: this.now() }); return token; }
  key(token) { return createHash('sha256').update(token).digest('hex'); }
  check(token, touch = true) {
    if (!/^[a-f0-9]{64}$/.test(token ?? '')) return false;
    const key = this.key(token), s = this.records.get(key), now = this.now();
    if (!s || now - s.at >= this.idleMs || now - s.born >= this.absoluteMs) { this.records.delete(key); return false; }
    if (touch) s.at = now; return true;
  }
  clear() { this.records.clear(); }
}
export function allowedHost(raw) { return /^(localhost|127\.0\.0\.1|\[::1\])(?::[0-9]{1,5})?$/.test(raw ?? ''); }
export function sameOrigin(req) { return req.headers.origin === `http://${req.headers.host}`; }
export function sessionCookieName(instance = '') {
  if (!instance) return 'pw_session'; // Existing vaults retain their legacy behavior.
  if (!/^[a-z0-9][a-z0-9_-]{0,63}$/.test(instance)) throw Error('Invalid instance identifier');
  return `pw_session_${instance}`;
}
export function sessionToken(cookie, name = 'pw_session') {
  const prefix = name + '=';
  const matches = (cookie ?? '').split(';').map(s => s.trim()).filter(s => s.startsWith(prefix));
  return matches.length === 1 ? matches[0].slice(prefix.length) : '';
}
export async function readPasswordBody(req) {
  if (req.headers['content-type'] !== 'application/json') throw new Error('JSON required');
  const chunks = []; let size = 0;
  for await (const chunk of req) { const bytes = Buffer.from(chunk); size += bytes.length; if (size > 4096) throw new Error('Body too large'); chunks.push(bytes); }
  return JSON.parse(Buffer.concat(chunks).toString('utf8'));
}
