'use client';

import { useCallback, useEffect, useState, type FormEvent } from 'react';
import { api, ApiError } from './api';
import { AgentConsole, GroupAdminConsole, SupervisorConsole } from './enrol';
import { MemberApp } from './member';
import { SecurityKeyCard } from './security-key';
import { LicenceCard, PractitionerGate, TriageDesk } from './triage';
import { DutyCard, FinanceConsole, MedicalDirectorConsole, NetworkConsole, OperationsConsole, PharmacyConsole, PhysicianConsole } from './staff';

const PORTAL_KEY = 'pontera.portal';

export type PortalId = 'clients' | 'professionals' | 'facilities';
/** Which roles belong to which front door. Anything not listed as client or professional is facility/operations staff. */
const CLIENT_ROLES = ['member', 'group_admin'];
const PROFESSIONAL_ROLES = ['physician', 'triage_nurse', 'medical_director'];
function portalOf(role: string): PortalId { return CLIENT_ROLES.includes(role) ? 'clients' : PROFESSIONAL_ROLES.includes(role) ? 'professionals' : 'facilities'; }
const PORTALS: { id: PortalId; icon: string; title: string; text: string }[] = [
  { id: 'clients', icon: '👪', title: 'Clients', text: 'Book appointments for consultation, access your health records, and manage your health, including family' },
  { id: 'professionals', icon: '🩺', title: 'Professionals', text: 'Teleconsult, prescribe & manage patients, grow your practice' },
  { id: 'facilities', icon: '🏥', title: 'Facilities', text: 'Manage resources, billing, payroll, inventory, reporting and operation' },
];

const DUTIES: Record<'professionals' | 'facilities', [string, string][]> = {
  professionals: [
    ['Physician', 'Sees patients by video, prescribes, orders labs'],
    ['Triage nurse', 'Sorts the queue and flags urgent cases'],
    ['Medical director', 'Oversees care, licences and clinical rules'],
  ],
  facilities: [
    ['Pharmacy', 'Fills prescriptions and hands medicine to the rider'],
    ['Network manager', 'Onboards pharmacies and partners'],
    ['Operations manager', 'Watches deliveries and fixes problems'],
    ['Finance officer', 'Payments, payouts and reports'],
    ['Agent supervisor', 'Leads the enrolment agents'],
    ['Enrolment agent', 'Signs members up in the field'],
    ['System administrator', 'Access, keys and security'],
  ],
};

const TOKEN_KEY = 'pontera.session'; // sessionStorage: cleared when the tab closes. See findings F-39 on cookie hardening.

type Me = { mfaProvisioned: boolean; userId: string; roles: string[]; activeRole: string | null; stepUpRequired: Record<string, string[]> };

export default function Home() {
  const [token, setToken] = useState<string | null>(null);
  const [ready, setReady] = useState(false);
  const [me, setMe] = useState<Me | null>(null);
  const [portal, setPortalState] = useState<PortalId | null>(null);
  const setPortal = useCallback((p: PortalId | null) => { setPortalState(p); try { if (p) sessionStorage.setItem(PORTAL_KEY, p); else sessionStorage.removeItem(PORTAL_KEY); } catch { /* ignore */ } }, []);

  useEffect(() => {
    try { const p = sessionStorage.getItem(PORTAL_KEY); if (p === 'clients' || p === 'professionals' || p === 'facilities') setPortalState(p); } catch { /* ignore */ }
    try { setToken(sessionStorage.getItem(TOKEN_KEY)); } catch { /* storage unavailable: stay signed out */ }
    setReady(true);
  }, []);

  const signOut = useCallback(async () => {
    if (token) await api('/api/v1/auth/logout', { method: 'POST', token }).catch(() => undefined);
    try { sessionStorage.removeItem(TOKEN_KEY); } catch { /* ignore */ }
    setToken(null); setMe(null); setPortal(null);
  }, [token, setPortal]);

  const loadMe = useCallback(async (t: string) => {
    try { setMe(await api<Me>('/api/v1/me', { token: t })); }
    catch (e) { if (e instanceof ApiError && e.status === 401) { try { sessionStorage.removeItem(TOKEN_KEY); } catch { /* ignore */ } setToken(null); setMe(null); } }
  }, []);
  useEffect(() => { if (token) void loadMe(token); }, [token, loadMe]);

  if (!ready) return <main><p className="muted">Loading…</p></main>;
  return (
    <main>
      <div className="topbar"><span className="brand">Pontera</span></div>
      <div className="banner" role="note">
        <strong>This is a test version.</strong>
      </div>
      {!token ? (!portal ? <PortalChooser onPick={setPortal} />
        : <SignIn portal={portal} onBack={() => setPortal(null)} onSignedIn={(t) => { try { sessionStorage.setItem(TOKEN_KEY, t); } catch { /* ignore */ } setToken(t); }} />)
        : !me ? <p className="muted">Loading your account…</p>
        : <PortalGate token={token} me={me} portal={portal} onChanged={() => loadMe(token)} onSignOut={signOut} onWrongDoor={setPortal} />}
    </main>
  );
}

function PortalChooser({ onPick }: { onPick: (p: PortalId) => void }) {
  return (
    <section aria-label="Choose where to sign in">
      <div className="hero"><h1>Care you can reach</h1><p>See a doctor, get medicine delivered, pay your way.</p></div>
      <p className="muted" style={{ margin: '6px 0' }}>Choose where you are signing in.</p>
      <div className="portals">
        {PORTALS.map((p) => (
          <button key={p.id} className="tile portal" onClick={() => onPick(p.id)}>
            <span className="ico" aria-hidden>{p.icon}</span><span className="t">{p.title}</span><span className="d">{p.text}</span>
          </button>
        ))}
      </div>
    </section>
  );
}

/** Only shows the account's roles that belong to the door it came through. Display separation only: the API itself does not know which door was used. */
function PortalGate({ token, me, portal, onChanged, onSignOut, onWrongDoor }: { token: string; me: Me; portal: PortalId | null; onChanged: () => void; onSignOut: () => void; onWrongDoor: (p: PortalId | null) => void }) {
  const target = portal ?? (me.roles.length ? portalOf(me.roles[0]) : null);
  const roles = target ? me.roles.filter((r) => portalOf(r) === target) : me.roles;
  const active = me.activeRole && roles.includes(me.activeRole) ? me.activeRole : null;
  const mustSwitch = roles.length === 1 && me.activeRole !== roles[0];
  useEffect(() => { if (!portal && target) onWrongDoor(target); }, [portal, target, onWrongDoor]);
  useEffect(() => { if (mustSwitch) void api('/api/v1/auth/role/switch', { method: 'POST', token, body: { role: roles[0] } }).then(onChanged).catch(() => undefined); }, [mustSwitch, roles, token, onChanged]);
  if (roles.length === 0) {
    const others = Array.from(new Set(me.roles.map(portalOf)));
    return (
      <section className="card" role="alert"><h2>Wrong door</h2>
        <p>This phone number is not set up for {PORTALS.find((p) => p.id === portal)?.title ?? 'this'} sign-in.{others.length > 0 && <> It is set up for: {others.map((o) => PORTALS.find((p) => p.id === o)?.title).join(', ')}.</>}</p>
        <div className="row"><button onClick={onSignOut}>Sign out and choose again</button></div>
      </section>
    );
  }
  if (mustSwitch) return <p className="muted">Loading your account…</p>;
  return <Account token={token} me={{ ...me, roles, activeRole: active }} onChanged={onChanged} onSignOut={onSignOut} />;
}

function SignIn({ portal, onBack, onSignedIn }: { portal: PortalId; onBack: () => void; onSignedIn: (token: string) => void }) {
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
      <div className="row" style={{ justifyContent: 'space-between' }}><h2 id="signin-h">Sign in: {PORTALS.find((p) => p.id === portal)?.title}</h2><button type="button" className="secondary" onClick={onBack}>← Back</button></div>
      <p className="muted">{PORTALS.find((p) => p.id === portal)?.text}</p>
      {portal !== 'clients' && <ul className="duties">{DUTIES[portal].map(([r, d]) => <li key={r}><strong>{r}</strong> {d}</li>)}</ul>}
      {!sent ? (
        <form onSubmit={requestCode}>
          <label htmlFor="phone">Your phone number</label>
          <input id="phone" inputMode="tel" autoComplete="tel" placeholder="0803 123 4567" value={phone} onChange={(e) => setPhone(e.target.value)} required />
          <p className="muted">We will send a 6-digit code to this number. {portal === 'clients' ? '' : 'You will be asked for a second code from your authenticator app after this one.'}</p>
          <button disabled={busy || phone.trim().length < 10}>{busy ? 'Sending…' : 'Send me a code'}</button>
        </form>
      ) : (
        <form onSubmit={verify}>
          <p>We sent a code to <strong>{phone}</strong>.</p>
          <label htmlFor="code">6-digit code from the text message</label>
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
        stepUp.includes('mfa') && stepUp.every((f) => f === 'mfa' || f === 'hardware_key')
          ? <MfaCard token={token} provisioned={me.mfaProvisioned} onDone={onChanged} />
          : stepUp.length === 1 && stepUp[0] === 'hardware_key'
          ? <SecurityKeyCard token={token} onDone={onChanged} />
          : stepUp.every((f) => f === 'mfa')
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

      {me.activeRole === 'member' && stepUp.length === 0 && <MemberApp token={token} onChanged={onChanged} />}
      {me.activeRole === 'triage_nurse' && stepUp.length === 0 && (
        <PractitionerGate token={token} role="triage_nurse"><div className="staff two"><DutyCard token={token} /><LicenceCard token={token} body="NMCN" /><TriageDesk token={token} /><div className="span"><ClinicianQueue token={token} canAcknowledge /></div></div></PractitionerGate>
      )}
      {me.activeRole && me.activeRole !== 'triage_nurse' && me.activeRole !== 'physician' && CLINICAL_ROLES.includes(me.activeRole) && stepUp.length === 0 && (
        <ClinicianQueue token={token} canAcknowledge={false} />
      )}
      {me.activeRole === 'physician' && stepUp.length === 0 && <PractitionerGate token={token} role="physician"><PhysicianConsole token={token} /></PractitionerGate>}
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
