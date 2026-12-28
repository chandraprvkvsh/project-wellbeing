let setup = false;
const $ = id => document.getElementById(id);
fetch('/_vault/status', { cache: 'no-store' }).then(r => r.json()).then(s => {
  setup = !s.initialized;
  $('title').textContent = setup ? 'Create your private vault' + (s.instance ? ' · ' + s.instance : '') : 'Unlock ' + (s.instance || 'Project Wellbeing');
  $('description').textContent = setup ? 'Set a password of at least 12 characters. This password encrypts your saved conversations and context and is required after a restart or lock.' : 'Enter your password to sign in. Your encrypted data stays saved between runs.';
  $('confirmation').hidden = !setup; $('confirm').required = setup;
  $('password').autocomplete = setup ? 'new-password' : 'current-password';
  $('submit').textContent = setup ? 'Create encrypted vault' : 'Sign in and unlock';
  $('form').hidden = false;
}).catch(() => $('error').textContent = 'Cannot reach the local vault.');
$('form').addEventListener('submit', async e => {
  e.preventDefault(); $('error').textContent = '';
  if (setup && $('password').value !== $('confirm').value) { $('error').textContent = 'Passwords do not match.'; return; }
  $('submit').disabled = true;
  try {
    const r = await fetch(setup ? '/_vault/setup' : '/_vault/login', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ password: $('password').value }) });
    $('password').value = ''; $('confirm').value = '';
    if (!r.ok) { const d = await r.json(); throw new Error(d.error || 'Unable to unlock.'); }
    location.replace('/');
  } catch (e) { $('error').textContent = e.message; $('submit').disabled = false; }
});
