'use client';
import { useEffect, useState } from 'react';
import { startAuthentication, startRegistration } from '@simplewebauthn/browser';
import { api } from './api';
import { Err } from './staff';

/** Last sign-in step for system administrators: touch a security key. The first time, the key is added; afterwards it is checked. */
export function SecurityKeyCard({ token, onDone }: { token: string; onDone: () => void }) {
  const [registered, setRegistered] = useState<number | null>(null); const [busy, setBusy] = useState(false); const [error, setError] = useState('');
  useEffect(() => { api<{ registered: number }>('/api/v1/auth/webauthn/status', { token }).then((s) => setRegistered(s.registered)).catch((e) => setError((e as Error).message)); }, [token]);

  async function run() {
    setBusy(true); setError('');
    try {
      if (registered === 0) {
        const optionsJSON = await api<Parameters<typeof startRegistration>[0]['optionsJSON']>('/api/v1/auth/webauthn/register/options', { method: 'POST', token });
        const response = await startRegistration({ optionsJSON });
        await api('/api/v1/auth/webauthn/register/verify', { method: 'POST', token, body: { response, label: 'Security key' } });
      } else {
        const optionsJSON = await api<Parameters<typeof startAuthentication>[0]['optionsJSON']>('/api/v1/auth/webauthn/login/options', { method: 'POST', token });
        const response = await startAuthentication({ optionsJSON });
        await api('/api/v1/auth/webauthn/login/verify', { method: 'POST', token, body: { response } });
      }
      onDone();
    } catch (e) { setError(e instanceof Error && e.name === 'NotAllowedError' ? 'The security key step was cancelled or timed out. Try again.' : (e as Error).message); }
    finally { setBusy(false); }
  }
  return (
    <section className="card" aria-labelledby="sk-h">
      <h2 id="sk-h">{registered === 0 ? 'Add your security key' : 'Use your security key'}</h2>
      <p>{registered === 0 ? 'System administrators sign in with a physical security key as well. Plug it in or hold it to your phone, then choose the button and touch the key when it lights up.' : 'Plug in or hold up your security key, choose the button and touch the key.'}</p>
      <Err text={error} />
      <button onClick={run} disabled={busy || registered === null}>{busy ? 'Waiting for the key…' : registered === 0 ? 'Add my security key' : 'Use my security key'}</button>
    </section>
  );
}
