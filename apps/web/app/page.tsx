'use client';

import { useCallback, useEffect, useState, type FormEvent } from 'react';
import { api, ApiError } from './api';
import { AgentConsole, ConsentGate, BecomeAgentCard, ConsentCard, DependantsCard, GroupAdminConsole, GroupsMemberCard, SupervisorConsole } from './enrol';
import { DutyCard, FinanceConsole, MedicalDirectorConsole, NetworkConsole, OperationsConsole, PharmacyConsole, PhysicianConsole } from './staff';

const TOKEN_KEY = 'pontera.session'; // sessionStorage: cleared when the tab closes. See findings F-39 on cookie hardening.

type Me = { mfaProvisioned: boolean; userId: string; roles: string[]; activeRole: string | null; stepUpRequired: Record<string, string[]> };
type Benefit = { category: string; allowed: boolean; reason: string; availableFrom: string | null };
type Cover = {
  policy: unknown; message?: string; asOf?: string;
  cover?: { status: string; graceEndsOn: string; reinstatementEndsOn: string };
  benefits?: Benefit[]; rules?: { version: string; status: string };
};
type IntakeResult = {
  status: string; redFlag: boolean; redFlagLabels: string[]; guidance: string; message: string;
  rules: { version: string; status: string; signOff: string };
};

const CATEGORY_LABEL: Record<string, string> = {
  general_illness: 'General illness', pre_existing: 'Conditions you had before joining',
  specific_treatment: 'Specific treatments and surgeries', maternity: 'Maternity', accident: 'Accidents and injuries',
};
const STATUS_LABEL: Record<string, string> = {
  active: 'Cover active', grace: 'Payment overdue (grace period)', lapsed_reinstatable: 'Cover ended (can be restored)',
  lapsed: 'Cover ended', not_started: 'Not started yet',
};

export default function Home() {
  const [token, setToken] = useState<string | null>(null);
  const [ready, setReady] = useState(false);
  const [me, setMe] = useState<Me | null>(null);

  useEffect(() => {
    try { setToken(sessionStorage.getItem(TOKEN_KEY)); } catch { /* storage unavailable: stay signed out */ }
    setReady(true);
  }, []);

  const signOut = useCallback(async () => {
    if (token) await api('/api/v1/auth/logout', { method: 'POST', token }).catch(() => undefined);
    try { sessionStorage.removeItem(TOKEN_KEY); } catch { /* ignore */ }
    setToken(null); setMe(null);
  }, [token]);

  const loadMe = useCallback(async (t: string) => {
    try { setMe(await api<Me>('/api/v1/me', { token: t })); }
    catch (e) { if (e instanceof ApiError && e.status === 401) { try { sessionStorage.removeItem(TOKEN_KEY); } catch { /* ignore */ } setToken(null); setMe(null); } }
  }, []);
  useEffect(() => { if (token) void loadMe(token); }, [token, loadMe]);

  if (!ready) return <main><p className="muted">Loading…</p></main>;
  return (
    <main>
      <h1>Pontera</h1>
      <p className="muted">Primary care for you and your family.</p>
      <div className="banner" role="note">
        <strong>Test version.</strong> Benefit rules and health-screening rules shown here are placeholders and have not been approved.
        Do not use this for real medical decisions. In an emergency go to the nearest hospital.
      </div>
      {!token ? <SignIn onSignedIn={(t) => { try { sessionStorage.setItem(TOKEN_KEY, t); } catch { /* ignore */ } setToken(t); }} />
        : !me ? <p className="muted">Loading your account…</p>
        : <Account token={token} me={me} onChanged={() => loadMe(token)} onSignOut={signOut} />}
    </main>
  );
}

function SignIn({ onSignedIn }: { onSignedIn: (token: string) => void }) {
  const [phone, setPhone] = useState('');
  const [code, setCode] = useState('');
  const [sent, setSent] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  async function requestCode(e: FormEvent) {
    e.preventDefault(); setBusy(true); setError('');
    try { await api('/api/v1/auth/otp/request', { method: 'POST', body: { phone } }); setSent(true); }
    catch (err) { setError(err instanceof ApiError && err.status === 400 ? 'Enter a Nigerian mobile number, for example 0803 123 4567.' : (err as Error).message); }
    finally { setBusy(false); }
  }
  async function verify(e: FormEvent) {
    e.preventDefault(); setBusy(true); setError('');
    try { const r = await api<{ token: string }>('/api/v1/auth/otp/verify', { method: 'POST', body: { phone, code, deviceFingerprint: deviceId() } }); onSignedIn(r.token); }
    catch (err) { setError((err as Error).message); }
    finally { setBusy(false); }
  }

  return (
    <section className="card" aria-labelledby="signin-h">
      <h2 id="signin-h">Sign in</h2>
      {!sent ? (
        <form onSubmit={requestCode}>
          <label htmlFor="phone">Your phone number</label>
          <input id="phone" inputMode="tel" autoComplete="tel" placeholder="0803 123 4567" value={phone} onChange={(e) => setPhone(e.target.value)} required />
          <p className="muted">We will send a 6-digit code to this number.</p>
          <button disabled={busy || phone.trim().length < 10}>{busy ? 'Sending…' : 'Send me a code'}</button>
        </form>
      ) : (
        <form onSubmit={verify}>
          <p>We sent a code to <strong>{phone}</strong>.</p>
          <label htmlFor="code">6-digit code</label>
          <input id="code" inputMode="numeric" autoComplete="one-time-code" maxLength={6} pattern="\d{6}" value={code} onChange={(e) => setCode(e.target.value.replace(/\D/g, ''))} required />
          <div className="row" style={{ marginTop: 12 }}>
            <button disabled={busy || code.length !== 6}>{busy ? 'Checking…' : 'Sign in'}</button>
            <button type="button" className="secondary" onClick={() => { setSent(false); setCode(''); setError(''); }}>Use a different number</button>
          </div>
        </form>
      )}
      <p className="error" role="alert" aria-live="assertive">{error}</p>
    </section>
  );
}

function Account({ token, me, onChanged, onSignOut }: { token: string; me: Me; onChanged: () => void; onSignOut: () => void }) {
  const needsContext = me.roles.length > 1 && !me.activeRole;
  const stepUp = me.activeRole ? me.stepUpRequired[me.activeRole] ?? [] : [];
  const [coverKey, setCoverKey] = useState(0);

  async function pick(role: string) { await api('/api/v1/auth/role/switch', { method: 'POST', token, body: { role } }); onChanged(); }

  return (
    <>
      <div className="row" style={{ justifyContent: 'space-between' }}>
        <span className="muted">Signed in{me.activeRole ? ` as ${me.activeRole.replace(/_/g, ' ')}` : ''}</span>
        {me.roles.length > 1 && me.activeRole && (
          <label className="inline" style={{ fontWeight: 400 }}>Switch role
            <select value={me.activeRole} onChange={(e) => void pick(e.target.value)} style={{ width: 'auto' }}>{me.roles.map((r) => <option key={r} value={r}>{r.replace(/_/g, ' ')}</option>)}</select></label>
        )}
        <button className="secondary" onClick={onSignOut}>Sign out</button>
      </div>

      {needsContext && (
        <section className="card"><h2>Choose how you are using Pontera</h2>
          <div className="row">{me.roles.map((r) => <button key={r} className="secondary" onClick={() => pick(r)}>{r.replace(/_/g, ' ')}</button>)}</div>
        </section>
      )}

      {me.activeRole && stepUp.length > 0 && (
        stepUp.every((f) => f === 'mfa')
          ? <MfaCard token={token} provisioned={me.mfaProvisioned} onDone={onChanged} />
          : stepUp.includes('pin')
          ? <PinCard token={token} onDone={onChanged} />
          : stepUp.every((f) => f === 'device')
          ? <DeviceCard token={token} onDone={onChanged} />
          : (
            <section className="card" role="alert"><h2>Extra verification needed</h2>
              <p>This role needs more than a phone code ({stepUp.join(', ')}). That sign-in step is not available in the web app yet.</p>
            </section>
          )
      )}

      {me.activeRole === 'member' && stepUp.length === 0 && (<><CoverCard key={coverKey} token={token} /><PayCard token={token} onPaid={() => setCoverKey((k) => k + 1)} /><ConsultationCard token={token} /><LabResultsCard token={token} /><MedicinesCard token={token} /><ConsentGate token={token}><IntakeCard token={token} /></ConsentGate><DependantsCard token={token} /><GroupsMemberCard token={token} onChanged={onChanged} /><ConsentCard token={token} /><BecomeAgentCard token={token} /></>)}
      {me.activeRole && CLINICAL_ROLES.includes(me.activeRole) && stepUp.length === 0 && (
        <>{me.activeRole === 'triage_nurse' && <DutyCard token={token} />}<ClinicianQueue token={token} canAcknowledge={me.activeRole === 'triage_nurse'} /></>
      )}
      {me.activeRole === 'physician' && stepUp.length === 0 && <PhysicianConsole token={token} />}
      {me.activeRole === 'medical_director' && stepUp.length === 0 && <MedicalDirectorConsole token={token} />}
      {me.activeRole === 'pharmacy' && stepUp.length === 0 && <PharmacyConsole token={token} />}
      {me.activeRole === 'network_manager' && stepUp.length === 0 && <NetworkConsole token={token} />}
      {me.activeRole === 'operations_manager' && stepUp.length === 0 && <OperationsConsole token={token} />}
      {me.activeRole === 'finance_officer' && stepUp.length === 0 && <FinanceConsole token={token} />}
      {me.activeRole === 'group_admin' && stepUp.length === 0 && <GroupAdminConsole token={token} />}
      {me.activeRole === 'enrolment_agent' && stepUp.length === 0 && <AgentConsole token={token} />}
      {me.activeRole === 'agent_supervisor' && stepUp.length === 0 && <SupervisorConsole token={token} />}
      {me.activeRole && !['member', 'physician', 'medical_director', 'pharmacy', 'network_manager', 'operations_manager', 'triage_nurse', 'group_admin', 'enrolment_agent', 'agent_supervisor', 'finance_officer'].includes(me.activeRole) && stepUp.length === 0 && (
        <section className="card"><h2>Welcome</h2><p>The screens for this role are not built yet.</p></section>
      )}
    </>
  );
}

const CLINICAL_ROLES = ['triage_nurse', 'physician', 'medical_director'];

/** A random id kept in this browser. It is what "this device" means for the web app; a phone app will use its own. */
export function deviceId(): string {
  try {
    let d = localStorage.getItem('pontera.device');
    if (!d) { d = `web-${crypto.randomUUID()}`; localStorage.setItem('pontera.device', d); }
    return d;
  } catch { return ''; }
}

function DeviceCard({ token, onDone }: { token: string; onDone: () => void }) {
  const [error, setError] = useState('');
  async function bind() {
    setError('');
    try { await api('/api/v1/auth/device/bind', { method: 'POST', token, body: { fingerprint: deviceId(), label: 'Web browser' } }); onDone(); }
    catch (e) { setError((e as Error).message); }
  }
  return (
    <section className="card" aria-labelledby="dev-h"><h2 id="dev-h">Register this device</h2>
      <p>Enrolment agents work from one registered device. Registering this one stops any device you registered before.</p>
      <button onClick={bind}>Register this device</button>
      {error && <p className="error" role="alert" aria-live="assertive">{error}</p>}
    </section>
  );
}

function PinCard({ token, onDone }: { token: string; onDone: () => void }) {
  const [pin, setPin] = useState(''); const [mode, setMode] = useState<'enter' | 'set'>('enter'); const [error, setError] = useState('');
  async function submit(e: FormEvent) {
    e.preventDefault(); setError('');
    try { await api(mode === 'enter' ? '/api/v1/auth/pin/verify' : '/api/v1/auth/pin/set', { method: 'POST', token, body: { pin } }); setPin(''); onDone(); }
    catch (er) { setError((er as Error).message); }
  }
  return (
    <section className="card" aria-labelledby="pin-h"><h2 id="pin-h">{mode === 'enter' ? 'Enter your PIN' : 'Choose a PIN'}</h2>
      <form onSubmit={submit}>
        <label htmlFor="pin-i">{mode === 'enter' ? 'Your PIN' : 'New PIN (6 digits, not an obvious pattern)'}</label>
        <input id="pin-i" type="password" inputMode="numeric" autoComplete="off" value={pin} onChange={(e) => setPin(e.target.value)} required />
        <button>{mode === 'enter' ? 'Continue' : 'Save PIN'}</button>
        <button type="button" className="secondary" onClick={() => { setMode(mode === 'enter' ? 'set' : 'enter'); setError(''); }}>{mode === 'enter' ? 'I have not set a PIN yet' : 'I already have a PIN'}</button>
      </form>{error && <p className="error" role="alert" aria-live="assertive">{error}</p>}
    </section>
  );
}

function MfaCard({ token, provisioned, onDone }: { token: string; provisioned: boolean; onDone: () => void }) {
  const [code, setCode] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  async function submit(e: FormEvent) {
    e.preventDefault(); setBusy(true); setError('');
    try { await api('/api/v1/auth/mfa/verify', { method: 'POST', token, body: { code } }); onDone(); }
    catch (err) { setError((err as Error).message); setCode(''); }
    finally { setBusy(false); }
  }
  if (!provisioned) {
    return (
      <section className="card" role="alert"><h2>Authenticator not set up</h2>
        <p>Your authenticator app is set up for you by an administrator. Ask them to set it up, then sign in again.</p></section>
    );
  }
  return (
    <section className="card" aria-labelledby="mfa-h"><h2 id="mfa-h">Enter your authenticator code</h2>
      <form onSubmit={submit}>
        <label htmlFor="mfa">6-digit code from your authenticator app</label>
        <input id="mfa" inputMode="numeric" autoComplete="one-time-code" maxLength={6} value={code} onChange={(e) => setCode(e.target.value.replace(/\D/g, ''))} required />
        <div style={{ marginTop: 12 }}><button disabled={busy || code.length !== 6}>{busy ? 'Checking…' : 'Continue'}</button></div>
      </form>
      <p className="error" role="alert" aria-live="assertive">{error}</p>
    </section>
  );
}

type QueueItem = { id: string; labels: string[]; response_due_at: string; acknowledged_at: string | null; overdue: boolean };
type CaseDetail = { id: string; labels: string[]; responseDueAt: string; acknowledgedAt: string | null; overdue: boolean; complaint: string };

function minutesLeft(due: string) { return Math.round((new Date(due).getTime() - Date.now()) / 60000); }

function ClinicianQueue({ token, canAcknowledge }: { token: string; canAcknowledge: boolean }) {
  const [items, setItems] = useState<QueueItem[] | null>(null);
  const [rules, setRules] = useState<{ version: string; status: string } | null>(null);
  const [open, setOpen] = useState<CaseDetail | null>(null);
  const [error, setError] = useState('');

  const refresh = useCallback(async () => {
    try { const r = await api<{ items: QueueItem[]; rules: { version: string; status: string } }>('/api/v1/clinical/red-flags', { token }); setItems(r.items); setRules(r.rules); setError(''); }
    catch (e) { setError((e as Error).message); }
  }, [token]);
  useEffect(() => { void refresh(); const t = setInterval(refresh, 15000); return () => clearInterval(t); }, [refresh]);

  async function openCase(id: string) {
    try { setOpen(await api<CaseDetail>(`/api/v1/clinical/red-flags/${id}`, { token })); } catch (e) { setError((e as Error).message); }
  }
  async function acknowledge(id: string) {
    try { await api(`/api/v1/clinical/red-flags/${id}/acknowledge`, { method: 'POST', token }); setOpen(null); await refresh(); }
    catch (e) { setError((e as Error).message); await refresh(); }
  }

  const openCount = items?.filter((i) => !i.acknowledged_at).length ?? 0;
  return (
    <section className="card" aria-labelledby="q-h">
      <h2 id="q-h">Red-flag queue {items && <span className="pill">{openCount} open</span>}</h2>
      {rules && <p className="muted">Screening rules {rules.version} ({rules.status}). Each case has an owner queue and a response deadline.</p>}
      <p className="error" role="alert" aria-live="assertive">{error}</p>
      {items && items.length === 0 && <p>No red-flag cases.</p>}
      {items && items.length > 0 && (
        <table><thead><tr><th>Concern</th><th>Respond within</th><th /></tr></thead>
          <tbody>{items.map((i) => (
            <tr key={i.id}>
              <td>{i.labels.join(', ')}</td>
              <td>{i.acknowledged_at ? 'Acknowledged' : i.overdue ? <strong style={{ color: 'var(--bad-line)' }}>OVERDUE by {Math.abs(minutesLeft(i.response_due_at))} min</strong> : `${minutesLeft(i.response_due_at)} min`}</td>
              <td><button className="secondary" onClick={() => openCase(i.id)}>Open</button></td>
            </tr>))}</tbody></table>
      )}
      {open && (
        <div className="card" role="dialog" aria-label="Case detail">
          <h2>{open.labels.join(', ')}</h2>
          <p className="muted">The member wrote (opening this case is recorded in the audit log):</p>
          <blockquote style={{ margin: '8px 0', padding: '8px 12px', borderLeft: '4px solid var(--line)' }}>{open.complaint}</blockquote>
          <div className="row">
            {canAcknowledge && !open.acknowledgedAt && <button onClick={() => acknowledge(open.id)}>Acknowledge, I am responding</button>}
            {open.acknowledgedAt && <span className="pill active">Acknowledged</span>}
            {!canAcknowledge && <span className="muted">Only a triage nurse can acknowledge.</span>}
            <button className="secondary" onClick={() => setOpen(null)}>Close</button>
          </div>
        </div>
      )}
    </section>
  );
}

function CoverCard({ token }: { token: string }) {
  const [cover, setCover] = useState<Cover | null>(null);
  const [error, setError] = useState('');
  useEffect(() => { api<Cover>('/api/v1/members/me/cover', { token }).then(setCover).catch((e) => setError(e.message)); }, [token]);

  return (
    <section className="card" aria-labelledby="cover-h">
      <h2 id="cover-h">Your cover</h2>
      {error && <p className="error" role="alert">{error}</p>}
      {!cover && !error && <p className="muted">Loading…</p>}
      {cover && !cover.cover && <p>{cover.message ?? 'No cover yet.'}</p>}
      {cover?.cover && (
        <>
          <p><span className={`pill ${cover.cover.status === 'active' ? 'active' : cover.cover.status === 'grace' ? 'grace' : 'lapsed'}`}>{STATUS_LABEL[cover.cover.status] ?? cover.cover.status}</span></p>
          {cover.cover.status === 'grace' && <p>Your payment is overdue. Pay before <strong>{cover.cover.graceEndsOn}</strong> to keep your cover. Emergency care stays available during this time.</p>}
          <table><thead><tr><th>Care</th><th>Available</th></tr></thead>
            <tbody>{cover.benefits?.map((b) => (
              <tr key={b.category}><td>{CATEGORY_LABEL[b.category] ?? b.category}</td>
                <td>{b.allowed ? 'Yes' : b.availableFrom ? `From ${b.availableFrom}` : 'Not now'}</td></tr>))}</tbody></table>
          <p className="muted">Rules version {cover.rules?.version} ({cover.rules?.status}). Checked on {cover.asOf}.</p>
        </>
      )}
    </section>
  );
}

interface Plan { code: string; name: string; amountKobo: number; periodDays: number; status: string }
interface Wallet { totalContributedKobo: number; payments: { reference: string; amountKobo: number; status: string; createdAt: string }[] }
interface Started { reference: string; amountKobo: number; authorizationUrl: string; live: boolean; provider: string }
const naira = (kobo: number) => `₦${(kobo / 100).toLocaleString('en-NG', { minimumFractionDigits: 0 })}`;
const PAY_STATUS: Record<string, string> = {
  initiated: 'Waiting for payment', succeeded: 'Paid', failed: 'Failed', amount_mismatch: 'Amount did not match: under review', held_for_review: 'Received: under review',
};

function PayCard({ token, onPaid }: { token: string; onPaid: () => void }) {
  const [plan, setPlan] = useState<Plan | null>(null);
  const [wallet, setWallet] = useState<Wallet | null>(null);
  const [started, setStarted] = useState<Started | null>(null);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const [done, setDone] = useState('');
  const load = useCallback(() => {
    api<Plan[]>('/api/v1/plans', { token }).then((p) => setPlan(p[0] ?? null)).catch((e) => setError(e.message));
    api<Wallet>('/api/v1/members/me/wallet', { token }).then(setWallet).catch(() => undefined);
  }, [token]);
  useEffect(load, [load]);

  async function start() {
    setBusy(true); setError(''); setDone('');
    try {
      const s = await api<Started>('/api/v1/payments', { method: 'POST', token, body: { planCode: plan!.code } });
      if (s.provider === 'mock') setStarted(s); else window.location.assign(s.authorizationUrl);
    } catch (e) { setError((e as Error).message); } finally { setBusy(false); }
  }
  async function completeTest() {
    if (!started) return;
    setBusy(true); setError('');
    try {
      const r = await api<{ outcome: string }>(`/api/v1/payments/${started.reference}/mock-complete`, { method: 'POST', token });
      setStarted(null); setDone(r.outcome === 'held_for_review' ? 'Payment received. Your cover needs a review before it restarts.' : 'Payment received. Your cover is updated.');
      load(); onPaid();
    } catch (e) { setError((e as Error).message); } finally { setBusy(false); }
  }

  return (
    <section className="card" aria-labelledby="pay-h">
      <h2 id="pay-h">Pay your contribution</h2>
      {error && <p className="error" role="alert">{error}</p>}
      {done && <p role="status">{done}</p>}
      {plan && (
        <>
          <p>{plan.name}: <strong>{naira(plan.amountKobo)}</strong> for {plan.periodDays} days.</p>
          {plan.status === 'placeholder' && <p className="muted">This price is a placeholder and has not been approved.</p>}
          {!started && <button onClick={start} disabled={busy}>{busy ? 'Please wait…' : `Pay ${naira(plan.amountKobo)}`}</button>}
          {started && (
            <div role="group" aria-label="Test payment">
              <p className="muted">Test mode: no real money moves. Normally you would be taken to the payment page here.</p>
              <button onClick={completeTest} disabled={busy}>Complete test payment</button>
            </div>
          )}
        </>
      )}
      {wallet && wallet.payments.length > 0 && (
        <>
          <p className="muted">Total contributed: {naira(wallet.totalContributedKobo)}</p>
          <table><thead><tr><th>Date</th><th>Amount</th><th>Status</th></tr></thead>
            <tbody>{wallet.payments.slice(0, 5).map((p) => (
              <tr key={p.reference}><td>{p.createdAt.slice(0, 10)}</td><td>{naira(p.amountKobo)}</td><td>{PAY_STATUS[p.status] ?? p.status}</td></tr>))}</tbody></table>
        </>
      )}
    </section>
  );
}

interface Rx { id: string; status: string; delivery: boolean; controlled: boolean; expiresOn: string; items: { name: string; dose: string; instructions: string }[]; pharmacy: { name: string; addressText: string } | null; deliveryInfo: { id: string; status: string; handoverCode: string | null } | null }
interface Profile { dateOfBirth: string | null; address: { addressText: string; lat: number; lon: number } | null }
const RX_STATUS: Record<string, string> = {
  awaiting_second_approval: 'Waiting for a second doctor to approve', unrouted: 'Finding a pharmacy', routed: 'Sent to your pharmacy', verified: 'Pharmacist checked it',
  dispensed: 'Ready', collected: 'Collected', delivered: 'Delivered', delivery_failed: 'Delivery problem: we will contact you', cancelled: 'Cancelled', expired: 'Expired',
};
const DELIVERY_STATUS: Record<string, string> = { pending_courier: 'Finding a rider', courier_assigned: 'Rider assigned', picked_up: 'On the way', delivered: 'Delivered', failed: 'Delivery problem' };

interface LabResult { id: string; tests: string[]; releasedAt: string; results: { code: string; value: string; unit?: string; low?: number; high?: number; flag: string }[] }
const FLAG_TEXT: Record<string, string> = { normal: 'In the usual range', abnormal: 'Outside the usual range', critical: 'Needs urgent attention: your doctor will contact you' };
function LabResultsCard({ token }: { token: string }) {
  const [items, setItems] = useState<LabResult[]>([]);
  useEffect(() => { const load = () => api<LabResult[]>('/api/v1/members/me/lab-results', { token }).then(setItems).catch(() => undefined); load(); const t = setInterval(load, 20000); return () => clearInterval(t); }, [token]);
  if (items.length === 0) return null;
  return (
    <section className="card" aria-labelledby="lab-h">
      <h2 id="lab-h">Your lab results</h2>
      {items.map((l) => (
        <article key={l.id} className="card" aria-label="Lab result">
          <p className="muted">Released {l.releasedAt.slice(0, 10)}. Your doctor can explain what these mean.</p>
          <table><thead><tr><th>Test</th><th>Result</th><th /></tr></thead>
            <tbody>{l.results.map((v, i) => <tr key={i}><td>{v.code.replace(/_/g, ' ').toLowerCase()}</td><td>{v.value} {v.unit ?? ''}</td><td>{FLAG_TEXT[v.flag] ?? v.flag}</td></tr>)}</tbody></table>
        </article>
      ))}
    </section>
  );
}

interface OpenConsultation { id: string; channel: string; state: string }
function ConsultationCard({ token }: { token: string }) {
  const [items, setItems] = useState<OpenConsultation[]>([]);
  const [error, setError] = useState('');
  const [note, setNote] = useState('');
  const load = useCallback(() => { api<OpenConsultation[]>('/api/v1/members/me/consultations', { token }).then(setItems).catch((e) => setError(e.message)); }, [token]);
  useEffect(() => { load(); const t = setInterval(load, 15000); return () => clearInterval(t); }, [load]);
  async function join(id: string) {
    setError(''); setNote('');
    try {
      const r = await api<{ url: string; live: boolean }>(`/api/v1/members/me/consultations/${id}/join`, { method: 'POST', token });
      if (r.live) window.open(r.url, '_blank', 'noopener,noreferrer');
      else setNote('Test mode: the video service is not connected yet, so no call opens. A real link will appear here.');
    } catch (err) { setError((err as Error).message); }
  }
  if (items.length === 0 && !error) return null;
  return (
    <section className="card" aria-labelledby="consult-h">
      <h2 id="consult-h">Your consultation</h2>
      {error && <p className="error" role="alert">{error}</p>}
      {note && <p className="muted" role="status">{note}</p>}
      {items.map((c) => (
        <div key={c.id}>
          {c.state === 'none'
            ? <p>A doctor has picked up your request and will start your {c.channel === 'voice' ? 'call' : 'consultation'} shortly.</p>
            : <button onClick={() => join(c.id)}>Join your {c.channel === 'voice' ? 'voice call' : 'video consultation'}</button>}
        </div>
      ))}
    </section>
  );
}

function MedicinesCard({ token }: { token: string }) {
  const [rx, setRx] = useState<Rx[]>([]);
  const [profile, setProfile] = useState<Profile | null>(null);
  const [error, setError] = useState('');
  const [dob, setDob] = useState('');
  const [addr, setAddr] = useState('');
  const [busy, setBusy] = useState(false);
  const [places, setPlaces] = useState<{ lat: number; lon: number; label: string }[] | null>(null);
  const [point, setPoint] = useState<{ lat: number; lon: number } | null>(null);
  const [mapNote, setMapNote] = useState('');
  const load = useCallback(() => {
    api<Rx[]>('/api/v1/members/me/prescriptions', { token }).then(setRx).catch((e) => setError(e.message));
    api<Profile>('/api/v1/members/me/profile', { token }).then((p) => { setProfile(p); setDob(p.dateOfBirth ?? ''); setAddr(p.address?.addressText ?? ''); }).catch(() => undefined);
  }, [token]);
  useEffect(() => { load(); const t = setInterval(load, 20000); return () => clearInterval(t); }, [load]);

  async function save(e: FormEvent) {
    e.preventDefault(); setBusy(true); setError('');
    try {
      const body: Record<string, unknown> = {};
      if (dob) body.dateOfBirth = dob;
      if (addr.trim().length >= 5) {
        // Either the place you picked on the map, or the phone's location read only when you press save. Stored with your address (encrypted) for delivery.
        if (point) body.address = { addressText: addr.trim(), lat: point.lat, lon: point.lon };
        else {
          const pos = await new Promise<GeolocationPosition>((res, rej) => navigator.geolocation.getCurrentPosition(res, () => rej(new Error('Please allow location, or use "Find my address on the map".')), { timeout: 10000 }));
          body.address = { addressText: addr.trim(), lat: pos.coords.latitude, lon: pos.coords.longitude };
        }
      }
      await api('/api/v1/members/me/profile', { method: 'PUT', token, body });
      load();
    } catch (err) { setError((err as Error).message); } finally { setBusy(false); }
  }
  async function findOnMap() {
    setError(''); setMapNote(''); setPlaces(null); setPoint(null);
    try {
      const r = await api<{ available: boolean; places: { lat: number; lon: number; label: string }[] }>('/api/v1/members/me/address/lookup', { method: 'POST', token, body: { query: addr.trim() } });
      if (!r.available) setMapNote('Map search is not switched on. Your phone location will be used instead.');
      else if (r.places.length === 0) setMapNote('No match found. Add the area or town, or use your phone location.');
      else setPlaces(r.places);
    } catch (err) { setError((err as Error).message); }
  }
  async function rider(deliveryId: string, step: 'picked_up' | 'delivered') {
    setError('');
    try { await api(`/api/v1/members/me/deliveries/${deliveryId}/mock-courier`, { method: 'POST', token, body: { step } }); load(); }
    catch (err) { setError((err as Error).message); }
  }

  return (
    <section className="card" aria-labelledby="meds-h">
      <h2 id="meds-h">Your medicines</h2>
      {error && <p className="error" role="alert">{error}</p>}
      <form onSubmit={save}>
        <label htmlFor="dob">Date of birth</label>
        <input id="dob" type="date" value={dob} onChange={(e) => setDob(e.target.value)} />
        <label htmlFor="addr">Delivery address</label>
        <input id="addr" value={addr} onChange={(e) => { setAddr(e.target.value); setPoint(null); }} placeholder="House number, street, area" autoComplete="street-address" />
        <div className="row"><button type="button" className="secondary" disabled={addr.trim().length < 4} onClick={findOnMap}>Find my address on the map</button></div>
        <p className="muted">Pressing this sends the words you typed to our map provider. Without it, we use your phone's location when you save.</p>
        {mapNote && <p className="muted" role="status">{mapNote}</p>}
        {places && (
          <fieldset><legend>Choose your address</legend>
            {places.map((pl, i) => (
              <label key={i} className="inline"><input type="radio" name="place" onChange={() => { setPoint({ lat: pl.lat, lon: pl.lon }); setAddr(pl.label); }} /> {pl.label}</label>))}
          </fieldset>
        )}
        {point && <p className="muted" role="status">Map location chosen. Press Save details.</p>}
        <p className="muted">{profile?.address ? 'Address saved.' : 'Needed so a doctor can send your medicine to a pharmacy near you.'}</p>
        <button type="submit" className="secondary" disabled={busy}>{busy ? 'Saving…' : 'Save details'}</button>
      </form>
      {rx.length === 0 && <p className="muted">No prescriptions yet.</p>}
      {rx.map((r) => (
        <article key={r.id} className="card" aria-label="Prescription">
          <p><strong>{RX_STATUS[r.status] ?? r.status}</strong>{r.controlled ? ' · controlled medicine' : ''}</p>
          <ul>{r.items.map((i, k) => <li key={k}>{i.name} {i.dose}: {i.instructions}</li>)}</ul>
          {r.pharmacy && <p className="muted">Pharmacy: {r.pharmacy.name}, {r.pharmacy.addressText}</p>}
          {r.deliveryInfo && <p>Delivery: {DELIVERY_STATUS[r.deliveryInfo.status] ?? r.deliveryInfo.status}</p>}
          {r.deliveryInfo?.handoverCode && (
            <p>Give this code to the rider only when you have your medicine: <strong aria-label="Handover code">{r.deliveryInfo.handoverCode}</strong></p>
          )}
          {r.deliveryInfo && ['courier_assigned', 'picked_up'].includes(r.deliveryInfo.status) && (
            <div role="group" aria-label="Test rider" className="row">
              <span className="muted">Test mode rider:</span>
              {r.deliveryInfo.status === 'courier_assigned' && <button className="secondary" onClick={() => rider(r.deliveryInfo!.id, 'picked_up')}>Rider picked up</button>}
              {r.deliveryInfo.status === 'picked_up' && <button className="secondary" onClick={() => rider(r.deliveryInfo!.id, 'delivered')}>Rider delivered</button>}
            </div>
          )}
        </article>
      ))}
    </section>
  );
}

function IntakeCard({ token }: { token: string }) {
  const [text, setText] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [result, setResult] = useState<IntakeResult | null>(null);

  async function submit(e: FormEvent) {
    e.preventDefault(); setBusy(true); setError(''); setResult(null);
    try { setResult(await api<IntakeResult>('/api/v1/intakes', { method: 'POST', token, body: { complaint: text } })); setText(''); }
    catch (err) { setError((err as Error).message); }
    finally { setBusy(false); }
  }

  return (
    <section className="card" aria-labelledby="intake-h">
      <h2 id="intake-h">Tell us how you feel</h2>
      <p className="muted">This is not a diagnosis. A clinician will read what you write.</p>
      <form onSubmit={submit}>
        <label htmlFor="complaint">What is wrong? Write in your own words.</label>
        <textarea id="complaint" value={text} onChange={(e) => setText(e.target.value)} maxLength={4000} required />
        <div style={{ marginTop: 12 }}><button disabled={busy || text.trim().length < 3}>{busy ? 'Sending…' : 'Send'}</button></div>
      </form>
      <p className="error" role="alert" aria-live="assertive">{error}</p>

      {result && (
        <div aria-live="polite">
          <div className={result.redFlag ? 'emergency' : 'card'} role={result.redFlag ? 'alert' : 'status'}>
            {result.redFlag && <p><strong>{result.redFlagLabels.join(', ')}</strong></p>}
            <p>{result.guidance}</p>
          </div>
          <p>{result.message}</p>
          <p className="muted">Screening rules {result.rules.version} ({result.rules.status}, Medical Director sign-off: {result.rules.signOff}).</p>
        </div>
      )}
    </section>
  );
}
