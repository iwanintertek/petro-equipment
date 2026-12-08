const form = document.getElementById('loginForm');
const errorEl = document.getElementById('loginError');
const submitBtn = document.getElementById('loginSubmit');
const next = new URLSearchParams(location.search).get('next') || '/';
let setupMode = false;

function showError(msg) {
  errorEl.textContent = msg;
  errorEl.hidden = !msg;
}

async function init() {
  try {
    const res = await fetch('/api/auth/status', { cache: 'no-store' });
    const data = await res.json();
    if (data.username) {
      location.replace(next);
      return;
    }
    if (data.needsSetup) {
      setupMode = true;
      document.getElementById('loginTitle').textContent = 'Buat Akun Admin';
      document.getElementById('loginSub').textContent =
        'Belum ada akun. Buat username dan password untuk mengunci aplikasi ini (password minimal 8 karakter).';
      document.getElementById('confirmWrap').hidden = false;
      document.getElementById('loginPassword').autocomplete = 'new-password';
      submitBtn.textContent = 'Buat Akun & Masuk';
    }
  } catch {
    /* the form still works */
  }
  document.getElementById('loginUsername').focus();
}

document.addEventListener('click', (e) => {
  const t = e.target.closest('[data-toggle-pw]');
  if (!t) return;
  const input = document.getElementById(t.dataset.togglePw);
  const show = input.type === 'password';
  input.type = show ? 'text' : 'password';
  t.textContent = show ? 'Sembunyi' : 'Lihat';
});

form.addEventListener('submit', async (e) => {
  e.preventDefault();
  showError('');
  const username = form.username.value.trim();
  const password = form.password.value;
  if (!username || !password) {
    showError('Username dan password wajib diisi.');
    return;
  }
  if (setupMode && password !== form.confirm.value) {
    showError('Ulangi password tidak sama.');
    return;
  }
  submitBtn.disabled = true;
  try {
    const res = await fetch(setupMode ? '/api/auth/setup' : '/api/auth/login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username, password, next })
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(data.error || `Gagal (HTTP ${res.status})`);
    location.replace(data.next || '/');
  } catch (err) {
    showError(err.message);
    form.password.select();
  } finally {
    submitBtn.disabled = false;
  }
});

init();
