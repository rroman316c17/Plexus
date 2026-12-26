import { useState } from 'react';
import { api, json } from '../lib/api.js';
import { setToken } from '../lib/auth.js';
import { registrationError } from '../lib/validation.js';

export default function AuthScreen({ onAuthenticated, notify }) {
  const [mode, setMode] = useState('login');
  const [form, setForm] = useState({ username: '', password: '', displayName: '', remember: false });
  const [busy, setBusy] = useState(false);

  function update(name, value) {
    setForm(current => ({ ...current, [name]: value }));
  }

  async function submit(event) {
    event.preventDefault();
    if (mode === 'register') {
      const error = registrationError(form);
      if (error) return notify(error, 'error');
    }
    setBusy(true);
    try {
      const payload = mode === 'register'
        ? await api('/api/register', json('POST', {
            username: form.username, password: form.password, displayName: form.displayName,
          }))
        : await api('/api/login', json('POST', { username: form.username, password: form.password }));
      setToken(payload.token, form.remember);
      onAuthenticated(payload.user);
    } catch (error) {
      notify(error.message, 'error');
    } finally {
      setBusy(false);
    }
  }

  return (
    <main className="auth-shell">
      <section className="auth-card">
        <div className="brand-mark">P</div>
        <h1>Plexus</h1>
        <p>Сообщества, каналы и прямое общение</p>
        <div className="tabs" role="tablist">
          <button className={mode === 'login' ? 'active' : ''} onClick={() => setMode('login')}>Вход</button>
          <button className={mode === 'register' ? 'active' : ''} onClick={() => setMode('register')}>Регистрация</button>
        </div>
        <form onSubmit={submit}>
          <label>Имя учётной записи
            <input autoComplete="username" value={form.username} maxLength={32}
              onChange={event => update('username', event.target.value)} required />
          </label>
          {mode === 'register' && (
            <label>Отображаемое имя
              <input value={form.displayName} maxLength={64}
                onChange={event => update('displayName', event.target.value)} required />
            </label>
          )}
          <label>Пароль
            <input type="password" autoComplete={mode === 'login' ? 'current-password' : 'new-password'}
              value={form.password} minLength={8} maxLength={128}
              onChange={event => update('password', event.target.value)} required />
          </label>
          <label className="check"><input type="checkbox" checked={form.remember}
            onChange={event => update('remember', event.target.checked)} /> Запомнить меня</label>
          <button className="primary" disabled={busy}>{busy ? 'Подождите…' : mode === 'login' ? 'Войти' : 'Создать учётную запись'}</button>
        </form>
      </section>
    </main>
  );
}
