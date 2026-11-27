/** Ephemeral capability test. /probe must be a NEW anonymous volume, never a user's vault. */
import fs from 'node:fs/promises';
import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import net from 'node:net';
import assert from 'node:assert/strict';
const cipher = '/probe/cipher', mount = '/tmp/fuse-probe';
const password = randomBytes(32).toString('hex'), canary = `public-fixture-${randomBytes(20).toString('hex')}`;
let child;
let stage='empty-volume';
const delay = ms => new Promise(r => setTimeout(r, ms));
const mounted = async () => (await fs.readFile('/proc/self/mountinfo', 'utf8')).split('\n').some(l => l.split(' ')[4] === mount && l.includes(' - fuse.gocryptfs '));
async function run(cmd, args, input) {
  await new Promise((resolve, reject) => {
    const p = spawn(cmd, args, { stdio: ['pipe', 'ignore', 'ignore'] });
    p.on('error', reject); p.on('exit', code => code === 0 ? resolve() : reject(Error('Encrypted filesystem probe failed')));
    p.stdin.on('error', () => {}); p.stdin.end(input);
  });
}
async function withPassword(fn) {
  const socket='/tmp/fuse-password-'+randomBytes(16).toString('hex')+'.sock';let served=false;
  const server=net.createServer(s=>{if(served)return s.destroy();served=true;s.end(password+'\n');});
  await new Promise((resolve,reject)=>{server.once('error',reject);server.listen(socket,resolve);});
  await fs.chmod(socket,0o600);
  try{return await fn(`node /secure/password-helper.mjs ${socket}`);}
  finally{server.close();await fs.unlink(socket).catch(()=>{});}
}
async function mountIt() {
  await withPassword(async extpass=>{
  child = spawn('gocryptfs', ['-q', '-fg', '-allow_other', '-ko', 'default_permissions', '-extpass', extpass, cipher, mount], { stdio: ['pipe', 'ignore', 'ignore'] });
  let error; child.on('error', e => { error = e; }); child.stdin.on('error', () => {}); child.stdin.end();
  for (let i=0; i<200; i++) {
    if (await mounted()) return;
    if (error || child.exitCode !== null) break;
    await delay(50);
  }
  throw Error('Encrypted mount unavailable; no plaintext fallback');
  });
}
async function unmount() {
  if (await mounted()) await run('umount', [mount]);
  if (child && child.exitCode === null) {
    for (let i=0; i<100 && child.exitCode === null; i++) await delay(50);
    if (child.exitCode === null) { child.kill('SIGKILL'); throw Error('Encrypted probe did not exit cleanly'); }
  }
  assert.equal(await mounted(), false);
}
try {
  assert.deepEqual(await fs.readdir('/probe'), [], 'Probe volume must be new and empty');
  await fs.mkdir(cipher, {mode:0o700}); await fs.mkdir(mount, {mode:0o700});
  stage='init'; await withPassword(extpass=>run('gocryptfs', ['-q','-init','-extpass',extpass,cipher]));
  stage='mount'; await mountIt(); await fs.chmod(mount,0o755);
  await fs.mkdir(mount+'/data',{mode:0o700});await fs.chown(mount+'/data',1000,1000);
  const appArgs=['--reuid','app','--regid','app','--init-groups','--bounding-set=-all','--inh-caps=-all','--ambient-caps=-all','--no-new-privs','node','-e'];
  stage='app-write-fsync';
  await run('setpriv',[...appArgs,`const fs=require('fs');const text=fs.readFileSync(0);fs.writeFileSync('${mount}/data/canary',text,{mode:0o600});for(const p of ['${mount}/data/canary','${mount}/data']){const f=fs.openSync(p,'r');fs.fsyncSync(f);fs.closeSync(f);}`],canary);
  stage='unmount'; await unmount();
  async function scan(dir) { for(const e of await fs.readdir(dir,{withFileTypes:true})) { const p=dir+'/'+e.name; if(e.isDirectory())await scan(p);else assert.equal((await fs.readFile(p)).includes(Buffer.from(canary)),false); } }
  stage='ciphertext'; await scan(cipher); stage='remount'; await mountIt(); stage='read'; assert.equal(await fs.readFile(mount+'/data/canary','utf8'),canary);
  await run('setpriv',[...appArgs,`const fs=require('fs'),assert=require('assert/strict');assert.equal(fs.readFileSync('${mount}/data/canary','utf8'),fs.readFileSync(0,'utf8'));`],canary);
  stage='final-unmount'; await unmount();
  console.log('ENCRYPTED_FUSE_WRITE_FSYNC_UNMOUNT_CIPHERTEXT_REMOUNT_PASSED');
} catch {
  console.error(`Encrypted FUSE capability test failed at ${stage}. This Docker engine cannot be used safely by this setup.`); process.exitCode=1;
} finally { await unmount().catch(()=>{ child?.kill('SIGKILL'); process.exitCode=1; }); }
