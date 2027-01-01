'use client';

import { useCallback, useEffect, useState, type FormEvent, type ReactNode } from 'react';
import { api } from './api';
import { Err, useFeed, when } from './staff';
import { BecomeAgentCard, ConsentCard, ConsentGate, DependantsCard, GroupsMemberCard } from './enrol';

// ------------------------------------------------------------------ shared types and small helpers
export interface Reference {
  states: { name: string; capital: string; lat: number; lon: number }[]; associations: string[]; sexes: string[];
  contributionLimits: { minKobo: number; maxKobo: number };
}
export interface Address { addressText: string; lat: number; lon: number; approximate?: boolean }
export interface Profile {
  dateOfBirth: string | null; address: Address | null; registered: boolean;
  registration: { fullName: string; sex: string | null; state: string | null; town: string | null; occupation: string | null; association: string | null } | null;
  contribution: { interval: Interval; amountKobo: number } | null;
}
type Interval = 'daily' | 'weekly' | 'monthly';
type Benefit = { category: string; allowed: boolean; reason: string; availableFrom: string | null };
type Cover = { policy: unknown; message?: string; asOf?: string; cover?: { status: string; graceEndsOn: string; reinstatementEndsOn: string }; benefits?: Benefit[]; rules?: { version: string; status: string } };
type Queue = { state: 'none' | 'with_doctor' | 'waiting'; doctorName?: string | null; priority?: string; triaged?: boolean; position?: number; ahead?: number; doctorsOnDuty?: number; etaMinutes?: number | null; note?: string };
interface Rx { id: string; status: string; delivery: boolean; controlled: boolean; expiresOn: string; items: { name: string; dose: string; instructions: string }[]; pharmacy: { name: string; addressText: string } | null; deliveryInfo: { id: string; status: string; handoverCode: string | null } | null }
interface Plan { code: string; name: string; amountKobo: number; periodDays: number; status: string }
interface Wallet { totalContributedKobo: number; payments: { reference: string; amountKobo: number; status: string; createdAt: string }[] }
interface Started { reference: string; amountKobo: number; authorizationUrl: string; live: boolean; provider: string; coverDays: number }

export const naira = (kobo: number) => `₦${(kobo / 100).toLocaleString('en-NG', { maximumFractionDigits: 2 })}`;
const CATEGORY_LABEL: Record<string, string> = { general_illness: 'General illness', pre_existing: 'Conditions you had before joining', specific_treatment: 'Specific treatments and surgeries', maternity: 'Maternity', accident: 'Accidents and injuries' };
const STATUS_LABEL: Record<string, string> = { active: 'Cover active', grace: 'Payment overdue (grace period)', lapsed_reinstatable: 'Cover ended (can be restored)', lapsed: 'Cover ended', not_started: 'Not started yet' };
const RX_STATUS: Record<string, string> = {
  awaiting_address: 'We need your address', awaiting_second_approval: 'Waiting for a second doctor to approve', unrouted: 'Finding a pharmacy', routed: 'Sent to your pharmacy', verified: 'Pharmacist checked it',
  dispensed: 'Ready', collected: 'Collected', delivered: 'Delivered', delivery_failed: 'Delivery problem: we will contact you', cancelled: 'Cancelled', expired: 'Expired',
};
const DELIVERY_STATUS: Record<string, string> = { pending_courier: 'Finding a rider', courier_assigned: 'Rider assigned', picked_up: 'On the way', delivered: 'Delivered', failed: 'Delivery problem' };
const INTERVAL_WORD: Record<Interval, string> = { daily: 'every day', weekly: 'every week', monthly: 'every month' };
const PRESETS: Record<Interval, number[]> = { daily: [100, 200, 500], weekly: [500, 1000, 2000], monthly: [2000, 5000, 10000] };   // examples only, not prices

type View = 'home' | 'care' | 'cover' | 'medicines' | 'labs' | 'family' | 'privacy' | 'agent';
const VIEWS: View[] = ['home', 'care', 'cover', 'medicines', 'labs', 'family', 'privacy', 'agent'];
const fromHash = (): View => { const v = (typeof location !== 'undefined' ? location.hash : '').replace(/^#\/?/, '') as View; return VIEWS.includes(v) ? v : 'home'; };

// ------------------------------------------------------------------ the member's app: register once, then a home page with a tile for each service
export function MemberApp(props: { token: string; onChanged: () => void }) {
  const [note, setNote] = useState(''); const [bump, setBump] = useState(0);
  // Back from the payment page: ask the server to check the payment with the provider (the address bar's word is never taken).
  useEffect(() => {
    const ref = new URLSearchParams(window.location.search).get('paid');
    if (!ref) return;
    window.history.replaceState(null, '', window.location.pathname + '#/cover');
    api<{ outcome: string }>(`/api/v1/payments/${encodeURIComponent(ref)}/confirm`, { method: 'POST', token: props.token })
      .then((r) => { setNote(r.outcome === 'cover_started' || r.outcome === 'cover_extended' ? 'Payment received. Your cover is updated.' : r.outcome === 'not_paid_yet' ? 'We have not received that payment yet. If you paid, wait a moment and open "My cover and contributions" again.' : r.outcome === 'duplicate_event' || r.outcome === 'already_settled' ? 'That payment was already recorded.' : 'Your payment needs a check by our team. You do not need to pay again.'); setBump((b) => b + 1); })
      .catch((e) => setNote((e as Error).message));
  }, [props.token]);
  return <>{note && <section className="card" role="status" aria-live="polite"><strong>{note}</strong></section>}<MemberInner key={bump} {...props} /></>;
}

function MemberInner({ token, onChanged }: { token: string; onChanged: () => void }) {
  const [profile, setProfile] = useState<Profile | null>(null);
  const [ref, setRef] = useState<Reference | null>(null);
  const [error, setError] = useState('');
  const [editing, setEditing] = useState(false);
  const [view, setView] = useState<View>('home');
  const [coverKey, setCoverKey] = useState(0);

  const loadProfile = useCallback(() => api<Profile>('/api/v1/members/me/profile', { token }).then(setProfile).catch((e) => setError((e as Error).message)), [token]);
  useEffect(() => { void loadProfile(); api<Reference>('/api/v1/members/me/reference', { token }).then(setRef).catch((e) => setError((e as Error).message)); }, [token, loadProfile]);
  useEffect(() => { const read = () => setView(fromHash()); read(); window.addEventListener('hashchange', read); return () => window.removeEventListener('hashchange', read); }, []);
  const go = (v: View) => { location.hash = v === 'home' ? '' : `/${v}`; window.scrollTo({ top: 0 }); };

  if (error && !profile) return <section className="card"><Err text={error} /></section>;
  if (!profile || !ref) return <p className="muted">Loading your account…</p>;
  if (!profile.registered || editing) {
    return <RegisterPage token={token} reference={ref} profile={profile} editing={editing} onCancel={editing ? () => setEditing(false) : undefined}
      onDone={async () => { setEditing(false); await loadProfile(); }} />;
  }
  const first = profile.registration?.fullName.split(' ')[0] ?? '';
  if (view === 'home') return <Hub token={token} first={first} go={go} />;

  const page = (title: string, body: ReactNode) => (
    <>
      <div className="crumbs"><button className="secondary" onClick={() => go('home')} aria-label="Back to home">← Home</button><h2 style={{ margin: 0 }}>{title}</h2></div>
      {body}
    </>
  );
  switch (view) {
    case 'care': return page('Talk to a doctor', <CarePage token={token} />);
    case 'cover': return page('My cover and contributions', <><CoverCard key={coverKey} token={token} /><PayCard token={token} profile={profile} reference={ref} onSaved={loadProfile} onPaid={() => setCoverKey((k) => k + 1)} /></>);
    case 'medicines': return page('My medicines and delivery', <MedicinesPage token={token} profile={profile} reference={ref} onSaved={loadProfile} />);
    case 'labs': return page('My lab results', <LabResultsCard token={token} />);
    case 'family': return page('Family and groups', <><DependantsCard token={token} /><GroupsMemberCard token={token} onChanged={onChanged} /></>);
    case 'privacy': return page('My details and privacy', <><ProfileSummary profile={profile} onEdit={() => setEditing(true)} /><ConsentCard token={token} /></>);
    case 'agent': return page('Become an enrolment agent', <BecomeAgentCard token={token} />);
  }
}

// ------------------------------------------------------------------ home
function Hub({ token, first, go }: { token: string; first: string; go: (v: View) => void }) {
  const cover = useFeed<Cover>(token, '/api/v1/members/me/cover', 30000);
  const queue = useFeed<Queue>(token, '/api/v1/members/me/queue', 8000);
  const rx = useFeed<Rx[]>(token, '/api/v1/members/me/prescriptions', 20000);
  const status = cover.data?.cover?.status;
  const needAddress = rx.data?.filter((r) => r.status === 'awaiting_address').length ?? 0;
  const q = queue.data;
  const tile = (v: View, ico: string, title: string, desc: string, badge?: ReactNode) => (
    <button key={v} className="tile" onClick={() => go(v)}><span className="ico" aria-hidden>{ico}</span><span className="t">{title}</span><span className="d">{desc}</span>{badge}</button>
  );
  return (
    <>
      <div className="hero"><h1>Hello{first ? `, ${first}` : ''}</h1><p>What do you need today?</p></div>
      {needAddress > 0 && <div className="note" role="status">Your doctor has sent you medicine. <button className="secondary" style={{ minHeight: 36, padding: '4px 12px' }} onClick={() => go('medicines')}>Tell us where you are</button></div>}
      <div className="tiles">
        {tile('care', '🩺', 'Talk to a doctor', 'Describe how you feel and join the queue.',
          q?.state === 'with_doctor' ? <span className="badge good">A doctor is with you</span>
            : q?.state === 'waiting' ? <span className="badge">{q.priority === 'emergency' ? 'Emergency: first in line' : `You are number ${q.position}`}</span> : undefined)}
        {tile('cover', '🛡️', 'My cover and contributions', 'See what is covered. Pay what you can.',
          status ? <span className={`badge ${status === 'active' ? 'good' : status === 'grace' ? '' : 'bad'}`}>{STATUS_LABEL[status] ?? status}</span> : cover.data && !cover.data.cover ? <span className="badge">Not started: make your first contribution</span> : undefined)}
        {tile('medicines', '💊', 'My medicines and delivery', 'Prescriptions, nearest pharmacy and delivery.', needAddress > 0 ? <span className="badge bad">Address needed</span> : rx.data && rx.data.length > 0 ? <span className="badge">{rx.data.length} prescription{rx.data.length > 1 ? 's' : ''}</span> : undefined)}
        {tile('labs', '🧪', 'My lab results', 'Results your doctor has released to you.')}
        {tile('family', '👨‍👩‍👧', 'Family and groups', 'Add your children or spouse. Join your union or group.')}
        {tile('privacy', '🔒', 'My details and privacy', 'Your details, and what Pontera may do.')}
        {tile('agent', '🧑‍💼', 'Become an enrolment agent', 'Sign people up in your market or area.')}
      </div>
      <p className="muted">In an emergency, go to the nearest hospital. Do not wait for the app.</p>
    </>
  );
}

// ------------------------------------------------------------------ first-time registration
function RegisterPage({ token, reference, profile, editing, onCancel, onDone }: { token: string; reference: Reference; profile: Profile; editing: boolean; onCancel?: () => void; onDone: () => Promise<void> }) {
  const r = profile.registration;
  const [step, setStep] = useState(0);
  const [f, setF] = useState({
    fullName: r?.fullName ?? '', dateOfBirth: profile.dateOfBirth ?? '', sex: r?.sex ?? '', state: r?.state ?? '', town: r?.town ?? '', occupation: r?.occupation ?? '', association: r?.association ?? '',
  });
  const [interval, setIntervalV] = useState<Interval>(profile.contribution?.interval ?? 'weekly');
  const [amount, setAmount] = useState(profile.contribution ? String(profile.contribution.amountKobo / 100) : '');
  const [error, setError] = useState(''); const [busy, setBusy] = useState(false);
  const set = (k: keyof typeof f) => (v: string) => setF((o) => ({ ...o, [k]: v }));
  const today = new Date().toISOString().slice(0, 10);
  const lim = reference.contributionLimits;

  const ok0 = f.fullName.trim().length >= 2 && !!f.dateOfBirth && f.dateOfBirth <= today && !!f.sex;
  const ok1 = !!f.state && f.town.trim().length >= 2 && f.occupation.trim().length >= 2 && !!f.association;
  const kobo = Math.round(Number(amount) * 100);
  const amountOk = amount === '' || (kobo >= lim.minKobo && kobo <= lim.maxKobo);

  async function submit(e: FormEvent) {
    e.preventDefault(); setBusy(true); setError('');
    try {
      await api('/api/v1/members/me/profile', { method: 'PUT', token, body: {
        registration: { ...f, fullName: f.fullName.trim(), town: f.town.trim(), occupation: f.occupation.trim() },
        ...(amount !== '' ? { contribution: { interval, amountKobo: kobo } } : {}),
      } });
      await onDone();
    } catch (err) { setError((err as Error).message); } finally { setBusy(false); }
  }
  const field = (id: string, text: string, node: ReactNode, hint?: string) => <div><label htmlFor={id}>{text}</label>{node}{hint && <p className="muted" style={{ margin: '4px 0 0' }}>{hint}</p>}</div>;

  return (
    <>
      <div className="hero"><h1>{editing ? 'Your details' : 'Welcome to Pontera'}</h1><p>{editing ? 'Change anything that is out of date.' : 'Three quick steps so we can look after you properly.'}</p></div>
      <section className="card" aria-labelledby="reg-h">
        <div className="steps" aria-hidden>{[0, 1, 2].map((i) => <span key={i} className={i <= step ? 'on' : ''} />)}</div>
        <form onSubmit={submit}>
          {step === 0 && (<>
            <h2 id="reg-h">1 of 3 · About you</h2>
            {field('rn', 'Your full name', <input id="rn" value={f.fullName} onChange={(e) => set('fullName')(e.target.value)} autoComplete="name" required />)}
            <div className="grid2">
              {field('rd', 'Date of birth', <input id="rd" type="date" max={today} value={f.dateOfBirth} onChange={(e) => set('dateOfBirth')(e.target.value)} required />,
                'Doctors need your age to give the right dose, and the law limits some medicines by age.')}
              {field('rs', 'Sex', <select id="rs" value={f.sex} onChange={(e) => set('sex')(e.target.value)} required><option value="">Choose…</option>
                <option value="female">Female</option><option value="male">Male</option><option value="other">Other</option><option value="prefer_not_to_say">Prefer not to say</option></select>)}
            </div>
          </>)}
          {step === 1 && (<>
            <h2 id="reg-h">2 of 3 · Where you live and work</h2>
            <div className="grid2">
              {field('rt', 'State', <select id="rt" value={f.state} onChange={(e) => set('state')(e.target.value)} required><option value="">Choose your state…</option>{reference.states.map((s) => <option key={s.name} value={s.name}>{s.name}</option>)}</select>)}
              {field('rw', 'Town or area', <input id="rw" value={f.town} onChange={(e) => set('town')(e.target.value)} placeholder="For example Osogbo" required />)}
            </div>
            {field('ro', 'What work do you do?', <input id="ro" value={f.occupation} onChange={(e) => set('occupation')(e.target.value)} placeholder="Driver, trader, tailor…" required />)}
            {field('ra', 'Your union or group', <select id="ra" value={f.association} onChange={(e) => set('association')(e.target.value)} required><option value="">Choose…</option>{reference.associations.map((a) => <option key={a} value={a}>{a}</option>)}</select>,
              'Choose "None / other" if you do not belong to one.')}
            <p className="muted">You will give your delivery address later, only when a doctor prescribes medicine for you.</p>
          </>)}
          {step === 2 && (<>
            <h2 id="reg-h">3 of 3 · Your contribution</h2>
            <p>Pay what you can, as often as suits you. You are not locked in. You can change this at any time.</p>
            <ContributionPicker interval={interval} setInterval={setIntervalV} amount={amount} setAmount={setAmount} limits={lim} />
            <p className="muted">You can also skip this and decide when you pay.</p>
          </>)}
          <div className="row" style={{ marginTop: 16 }}>
            {step > 0 && <button type="button" className="secondary" onClick={() => setStep(step - 1)}>Back</button>}
            {step < 2 && <button type="button" onClick={() => setStep(step + 1)} disabled={step === 0 ? !ok0 : !ok1}>Next</button>}
            {step === 2 && <button disabled={busy || !ok0 || !ok1 || !amountOk}>{busy ? 'Saving…' : editing ? 'Save my details' : 'Finish and go to my home page'}</button>}
            {onCancel && <button type="button" className="secondary" onClick={onCancel}>Cancel</button>}
          </div>
          <Err text={error || (!amountOk ? `Choose an amount between ${naira(lim.minKobo)} and ${naira(lim.maxKobo)}.` : '')} />
        </form>
      </section>
    </>
  );
}

function ContributionPicker({ interval, setInterval, amount, setAmount, limits }: { interval: Interval; setInterval: (i: Interval) => void; amount: string; setAmount: (a: string) => void; limits: { minKobo: number; maxKobo: number } }) {
  return (
    <>
      <p style={{ margin: '8px 0 0', fontWeight: 600 }}>How often?</p>
      <div className="chips" role="radiogroup" aria-label="How often">{(['daily', 'weekly', 'monthly'] as Interval[]).map((i) =>
        <button key={i} type="button" role="radio" aria-checked={interval === i} className={`chip ${interval === i ? 'on' : ''}`} onClick={() => setInterval(i)}>{i[0].toUpperCase() + i.slice(1)}</button>)}</div>
      <p style={{ margin: '8px 0 0', fontWeight: 600 }}>How much each time?</p>
      <div className="chips">{PRESETS[interval].map((n) => <button key={n} type="button" className={`chip ${Number(amount) === n ? 'on' : ''}`} onClick={() => setAmount(String(n))}>₦{n.toLocaleString('en-NG')}</button>)}</div>
      <label htmlFor="amt">Or type your own amount (₦)</label>
      <input id="amt" inputMode="numeric" value={amount} onChange={(e) => setAmount(e.target.value.replace(/[^\d.]/g, ''))} placeholder={`${limits.minKobo / 100} to ${(limits.maxKobo / 100).toLocaleString('en-NG')}`} />
    </>
  );
}

function ProfileSummary({ profile, onEdit }: { profile: Profile; onEdit: () => void }) {
  const r = profile.registration;
  return (
    <section className="card" aria-labelledby="ps-h"><h2 id="ps-h">Your details</h2>
      <table><tbody>
        <tr><th>Name</th><td>{r?.fullName}</td></tr><tr><th>Date of birth</th><td>{profile.dateOfBirth}</td></tr>
        <tr><th>Lives in</th><td>{r?.town}, {r?.state}</td></tr><tr><th>Work</th><td>{r?.occupation}</td></tr><tr><th>Union or group</th><td>{r?.association}</td></tr>
        <tr><th>Delivery address</th><td>{profile.address ? profile.address.addressText + (profile.address.approximate ? ' (approximate)' : '') : 'Not given yet. You will be asked when you have a prescription.'}</td></tr>
      </tbody></table>
      <div className="row" style={{ marginTop: 12 }}><button className="secondary" onClick={onEdit}>Change my details</button></div>
    </section>
  );
}

// ------------------------------------------------------------------ care: queue, consultation, describing the problem
function CarePage({ token }: { token: string }) {
  const feed = useFeed<Queue>(token, '/api/v1/members/me/queue', 5000);
  const [sent, setSent] = useState<IntakeResult | null>(null);
  const q = feed.data;
  const hist = <HistoryCard token={token} refreshKey={`${q?.state}`} />;
  const idle = !q || q.state === 'none';
  // Order of the page: the complaint form first; once it is sent only the queue; the join button appears only when the doctor starts.
  if (q && q.state !== 'none' && sent) return (<><SentNotice result={sent} /><QueueCard q={q} /><ConsultationCard token={token} />{hist}</>);
  if (q && q.state !== 'none') return (<><QueueCard q={q} /><ConsultationCard token={token} />{hist}</>);
  return (<>
    {sent && <SentNotice result={sent} />}
    {idle && !sent && <ConsentGate token={token}><IntakeCard token={token} onSent={(r) => { setSent(r); void feed.refresh(); }} /></ConsentGate>}
    {sent && !q && <p className="muted">Checking your place in the queue…</p>}
    {sent && q?.state === 'none' && <section className="card"><p>Your complaint has been received. Your place in the queue will show here in a moment.</p><button className="secondary" onClick={() => void feed.refresh()}>Check again</button></section>}
    {hist}
  </>);
}

interface HistoryItem { id: string; forWho?: string | null; madeAt: string; summary: string; state: string; doctor: string | null; consultationStartedAt: string | null; consultationEndedAt: string | null; prescriptions: number }
const HISTORY_STATE: Record<string, string> = { waiting: 'Waiting for a doctor', with_doctor: 'With a doctor', completed: 'Completed', reviewed: 'Reviewed' };
function HistoryCard({ token, refreshKey }: { token: string; refreshKey: string }) {
  const [items, setItems] = useState<HistoryItem[] | null>(null); const [error, setError] = useState('');
  useEffect(() => { api<{ items: HistoryItem[] }>('/api/v1/members/me/history', { token }).then((r) => setItems(r.items)).catch((e) => setError(e.message)); }, [token, refreshKey]);
  return (
    <section className="card" aria-labelledby="hist-h">
      <h2 id="hist-h">My consultation history</h2>
      <Err text={error} />
      {items && items.length === 0 && <p className="muted">You have not made a complaint yet. When you do, it will be listed here.</p>}
      {items && items.length > 0 && (
        <table><thead><tr><th>Date</th><th>Complaint</th><th>Doctor</th><th>Status</th></tr></thead>
          <tbody>{items.map((i) => <tr key={i.id}>
            <td>{new Date(i.madeAt).toLocaleDateString('en-NG', { day: 'numeric', month: 'short', year: 'numeric' })}</td>
            <td>{i.forWho ? <strong>For {i.forWho}. </strong> : null}{i.summary}</td>
            <td>{i.doctor ? `Dr ${i.doctor.replace(/^dr\.?\s+/i, '')}` : '—'}</td>
            <td>{HISTORY_STATE[i.state] ?? i.state}{i.prescriptions > 0 ? ` · ${i.prescriptions} prescription${i.prescriptions > 1 ? 's' : ''}` : ''}</td>
          </tr>)}</tbody></table>
      )}
    </section>
  );
}

function SentNotice({ result }: { result: IntakeResult }) {
  return (
    <section className="card" aria-live="polite">
      <h2>Your complaint has been sent</h2>
      <div className={result.redFlag ? 'emergency' : 'note'} role={result.redFlag ? 'alert' : 'status'}>
        {result.redFlag && <p><strong>{result.redFlagLabels.join(', ')}</strong></p>}
        <p>{result.guidance}</p>
      </div>
      <p>{result.message}</p>
    </section>
  );
}

function QueueCard({ q }: { q: Queue }) {
  if (q.state === 'none') return null;
  const dr = q.doctorName ? `Dr ${q.doctorName.replace(/^dr\.?\s+/i, '')}` : 'a doctor';
  if (q.state === 'with_doctor') return <section className="card" role="status"><h2>It is your turn</h2><p>{q.doctorName ? <strong>{dr}</strong> : 'A doctor'} is ready to see you. The button to join appears below as soon as the consultation starts.</p></section>;
  if (!q.triaged) return (
    <section className="card" aria-live="polite" aria-labelledby="qc-h">
      <h2 id="qc-h">Sorting</h2>
      <div className="queue-hero"><div className="big" aria-hidden>…</div><p>The triage nurse is sorting the queue for doctors.</p></div>
      <p className="muted">This page updates by itself. Your place in the queue will appear here as soon as the nurse has sorted your request. If this is an emergency, go to the nearest hospital.</p>
    </section>
  );
  const ahead = q.ahead ?? 0;
  return (
    <section className="card" aria-labelledby="qc-h" aria-live="polite">
      <h2 id="qc-h">Your place in the queue</h2>
      <div className="queue-hero">
        {q.priority === 'emergency' ? <><div className="big">First</div><p><span className="pri emergency">Emergency</span> You are at the front of the line{q.doctorName ? <> to see <strong>{dr}</strong></> : null}.</p></>
          : <><div className="big">{q.position}</div><p>You are number <strong>{q.position}</strong> in the queue to see {q.doctorName ? <strong>{dr}</strong> : 'a doctor'}. {ahead === 0 ? 'You are next.' : `${ahead} ${ahead === 1 ? 'person is' : 'people are'} ahead of you.`}</p></>}
      </div>
      <div className="bar" aria-hidden><i style={{ width: `${ahead === 0 ? 96 : Math.max(8, 100 - ahead * 14)}%` }} /></div>
      {q.etaMinutes != null
        ? <p>Estimated wait: <strong>about {q.etaMinutes} minutes</strong>. {q.doctorsOnDuty} {q.doctorsOnDuty === 1 ? 'doctor is' : 'doctors are'} on duty.</p>
        : <p className="note">No doctor is on duty at this moment. You stay in the queue and will be seen as soon as one comes online. If this is an emergency, go to the nearest hospital.</p>}
      <p className="muted">The nurse has sorted your request. Emergencies are always seen first, so the wait can change. This page updates by itself.</p>
    </section>
  );
}

interface OpenConsultation { id: string; channel: string; state: string }
function ConsultationCard({ token }: { token: string }) {
  const [items, setItems] = useState<OpenConsultation[]>([]);
  const [error, setError] = useState('');
  const [room, setRoom] = useState<string | null>(null);
  const load = useCallback(() => { api<OpenConsultation[]>('/api/v1/members/me/consultations', { token }).then(setItems).catch((e) => setError(e.message)); }, [token]);
  useEffect(() => { load(); const t = setInterval(load, 5000); return () => clearInterval(t); }, [load]);
  async function join(id: string) {
    setError('');
    try {
      const r = await api<{ url: string; live: boolean }>(`/api/v1/members/me/consultations/${id}/join`, { method: 'POST', token });
      if (r.live) window.open(r.url, '_blank', 'noopener,noreferrer'); else setRoom(id);
    } catch (err) { setError((err as Error).message); }
  }
  const ready = items.filter((c) => c.state !== 'none').slice(0, 1);   // only a consultation the doctor has started, and only the newest
  if (ready.length === 0 && !error) return null;
  return (
    <section className="card" aria-labelledby="consult-h">
      <h2 id="consult-h">Your consultation</h2>
      <Err text={error} />
      {ready.map((c) => (
        <div key={c.id}>
          {room === c.id ? <CallRoom who="You" other="Your doctor" onLeave={() => setRoom(null)} />
            : <button onClick={() => join(c.id)}>Join your {c.channel === 'voice' ? 'voice call' : 'video consultation'}</button>}
        </div>
      ))}
    </section>
  );
}

/** A stand-in call screen for test mode. It sends no audio or video: it only shows what the real call will look like. */
export function CallRoom({ who, other, onLeave }: { who: string; other: string; onLeave: () => void }) {
  const [secs, setSecs] = useState(0);
  useEffect(() => { const t = setInterval(() => setSecs((s) => s + 1), 1000); return () => clearInterval(t); }, []);
  return (
    <div className="callroom" role="region" aria-label="Test call room">
      <strong>Test call room</strong> · {String(Math.floor(secs / 60)).padStart(2, '0')}:{String(secs % 60).padStart(2, '0')}
      <div className="stage"><div className="tilev">{other}</div><div className="tilev">{who}</div></div>
      <p className="muted" style={{ color: '#9fb3c1' }}>Simulated: no audio or video is sent. When the video service is switched on, the real call opens here.</p>
      <button className="secondary" onClick={onLeave}>Leave the room</button>
    </div>
  );
}

type IntakeResult = { status: string; redFlag: boolean; redFlagLabels: string[]; guidance: string; message: string; rules: { version: string; status: string; signOff: string } };

const ONSET = ['Today', '1 to 3 days ago', '4 to 7 days ago', '1 to 4 weeks ago', 'More than a month ago'];
const COURSE = ['Getting worse', 'About the same', 'Getting better', 'Comes and goes'];
const SEVERITY = ['Mild (I can do my normal things)', 'Moderate (it is slowing me down)', 'Severe (I cannot do my normal things)'];
const SYMPTOMS = ['Fever or chills', 'Headache', 'Cough', 'Sore throat', 'Body pain or aches', 'Tiredness', 'Dizziness', 'Nausea or vomiting', 'Diarrhoea', 'Stomach pain', 'Loss of appetite', 'Skin rash or itching', 'Pain when passing urine', 'Swelling', 'Trouble sleeping', 'Feeling very stressed or low'];

/** Builds the written summary the nurse and doctor read. Only things the patient reported are listed, never guesses. */
export function composeComplaint(f: { main: string; onset: string; course: string; severity: string; symptoms: string[]; tried: string; history: string; story: string; wish: string }): string {
  const line = (k: string, v: string) => (v.trim() ? `${k}: ${v.trim()}` : '');
  return [
    line('Main concern', f.main), line('Started', f.onset), line('Since then', f.course), line('How strong', f.severity),
    line('Also have', f.symptoms.join(', ')), line('Already tried / medicines taken', f.tried), line('Known conditions, allergies or pregnancy', f.history),
    line('In my own words', f.story), line('What I would like from the doctor', f.wish),
  ].filter(Boolean).join('\n');
}

function IntakeCard({ token, onSent }: { token: string; onSent: (r: IntakeResult) => void }) {
  const empty = { main: '', onset: '', course: '', severity: '', symptoms: [] as string[], tried: '', history: '', story: '', wish: '' };
  const deps = useFeed<{ items: { id: string; fullName: string; relationship: string; ageYears: number }[] }>(token, '/api/v1/members/me/dependants', 120000).data?.items ?? [];
  const [who, setWho] = useState('');
  const [f, setF] = useState(empty); const [busy, setBusy] = useState(false); const [error, setError] = useState(''); const [preview, setPreview] = useState(false);
  const set = <K extends keyof typeof empty>(k: K, v: (typeof empty)[K]) => setF((x) => ({ ...x, [k]: v }));
  const text = composeComplaint(f);
  const ready = f.main.trim().length >= 3 && !!f.onset && !!f.severity;
  const toggle = (x: string) => set('symptoms', f.symptoms.includes(x) ? f.symptoms.filter((y) => y !== x) : [...f.symptoms, x]);
  async function submit(e: FormEvent) {
    e.preventDefault(); setBusy(true); setError('');
    try { onSent(await api<IntakeResult>('/api/v1/intakes', { method: 'POST', token, body: { complaint: text, ...(who ? { dependantId: who } : {}) } })); }
    catch (err) { setError((err as Error).message); } finally { setBusy(false); }
  }
  const choice = (label: string, options: string[], value: string, on: (v: string) => void) => (
    <fieldset className="chips"><legend>{label}</legend>
      {options.map((o) => <label key={o} className={`chip${value === o ? ' on' : ''}`}><input type="radio" name={label} checked={value === o} onChange={() => on(o)} /> {o}</label>)}
    </fieldset>);
  return (
    <section className="card" aria-labelledby="intake-h">
      <h2 id="intake-h">Make a complaint</h2>
      <p className="muted">Answer as fully as you can. A nurse reads this first and sends you to a doctor, so a clear account saves time. This is not a diagnosis.</p>
      <form onSubmit={submit}>
        {deps.length > 0 && (
          <fieldset className="chips"><legend>Who is this for?</legend>
            <label className={`chip${who === '' ? ' on' : ''}`}><input type="radio" name="who" checked={who === ''} onChange={() => setWho('')} /> Me</label>
            {deps.map((d) => <label key={d.id} className={`chip${who === d.id ? ' on' : ''}`}><input type="radio" name="who" checked={who === d.id} onChange={() => setWho(d.id)} /> {d.fullName} ({d.relationship}, {d.ageYears})</label>)}
          </fieldset>
        )}
        <label htmlFor="c-main">What is the main problem? (required)</label>
        <input id="c-main" value={f.main} onChange={(e) => set('main', e.target.value)} maxLength={200} placeholder="For example: frequent yawning, tiredness and mild headaches" required />
        {choice('When did it start? (required)', ONSET, f.onset, (v) => set('onset', v))}
        {choice('Since it started it is', COURSE, f.course, (v) => set('course', v))}
        {choice('How strong is it? (required)', SEVERITY, f.severity, (v) => set('severity', v))}
        <fieldset className="chips"><legend>Do you also have any of these? Tick all that apply.</legend>
          {SYMPTOMS.map((x) => <label key={x} className={`chip${f.symptoms.includes(x) ? ' on' : ''}`}><input type="checkbox" checked={f.symptoms.includes(x)} onChange={() => toggle(x)} /> {x}</label>)}
        </fieldset>
        <label htmlFor="c-story">Tell us more in your own words: what happened, what you were doing, what makes it better or worse</label>
        <textarea id="c-story" value={f.story} onChange={(e) => set('story', e.target.value)} maxLength={1800} placeholder="For example: I stayed up late on three nights this week to finish some tasks. Since then I yawn often and have mild headaches and tiredness." />
        <label htmlFor="c-tried">What have you already tried, or which medicines have you taken?</label>
        <input id="c-tried" value={f.tried} onChange={(e) => set('tried', e.target.value)} maxLength={300} />
        <label htmlFor="c-hist">Any known illness, allergy, or pregnancy the doctor should know about?</label>
        <input id="c-hist" value={f.history} onChange={(e) => set('history', e.target.value)} maxLength={300} />
        <label htmlFor="c-wish">What would you like from the doctor?</label>
        <input id="c-wish" value={f.wish} onChange={(e) => set('wish', e.target.value)} maxLength={300} placeholder="For example: find the cause and tell me if I need tests" />
        <div className="row" style={{ marginTop: 12 }}>
          <button disabled={busy || !ready}>{busy ? 'Sending…' : 'Send to the nurse'}</button>
          <button type="button" className="secondary" onClick={() => setPreview((v) => !v)} disabled={!text}>{preview ? 'Hide' : 'See'} what the doctor will read</button>
        </div>
        {!ready && <p className="muted">To send: say the main problem, when it started, and how strong it is.</p>}
      </form>
      {preview && <pre className="summary" aria-label="Summary for the doctor">{text}</pre>}
      <Err text={error} />
    </section>
  );
}

// ------------------------------------------------------------------ cover and contributions
function CoverCard({ token }: { token: string }) {
  const [cover, setCover] = useState<Cover | null>(null); const [error, setError] = useState('');
  useEffect(() => { api<Cover>('/api/v1/members/me/cover', { token }).then(setCover).catch((e) => setError(e.message)); }, [token]);
  return (
    <section className="card" aria-labelledby="cover-h">
      <h2 id="cover-h">Your cover</h2>
      <Err text={error} />
      {!cover && !error && <p className="muted">Loading…</p>}
      {cover && !cover.cover && <p>{cover.message ?? 'No cover yet.'}</p>}
      {cover?.cover && (<>
        <p><span className={`pill ${cover.cover.status === 'active' ? 'active' : cover.cover.status === 'grace' ? 'grace' : 'lapsed'}`}>{STATUS_LABEL[cover.cover.status] ?? cover.cover.status}</span></p>
        {cover.cover.status === 'grace' && <p>Your payment is overdue. Pay before <strong>{cover.cover.graceEndsOn}</strong> to keep your cover. Emergency care stays available during this time.</p>}
        <table><thead><tr><th>Care</th><th>Available</th></tr></thead>
          <tbody>{cover.benefits?.map((b) => <tr key={b.category}><td>{CATEGORY_LABEL[b.category] ?? b.category}</td><td>{b.allowed ? 'Yes' : b.availableFrom ? `From ${b.availableFrom}` : 'Not now'}</td></tr>)}</tbody></table>
        <p className="muted">Rules version {cover.rules?.version} ({cover.rules?.status}). Checked on {cover.asOf}.</p>
      </>)}
      <details><summary>How does my cover work?</summary>
        <p>You do <strong>not</strong> pick a plan. There is one cover for everyone. It starts by itself when your first contribution is confirmed, and it includes all five kinds of care in the table above.</p>
        <p>Some care opens only after a waiting time (for example maternity, or conditions you had before joining). The table shows the date it opens. Emergency care is never held back.</p>
        <p>The more you contribute, the longer your cover runs. If a payment is late you get a short grace period before the cover ends.</p>
        <p className="muted">These rules are placeholders until the company and insurer approve them.</p>
      </details>
    </section>
  );
}

function PayCard({ token, profile, reference, onSaved, onPaid }: { token: string; profile: Profile; reference: Reference; onSaved: () => void; onPaid: () => void }) {
  const [plan, setPlan] = useState<Plan | null>(null); const [wallet, setWallet] = useState<Wallet | null>(null); const [started, setStarted] = useState<Started | null>(null);
  const [interval, setIntervalV] = useState<Interval>(profile.contribution?.interval ?? 'weekly');
  const [amount, setAmount] = useState(profile.contribution ? String(profile.contribution.amountKobo / 100) : '');
  const [error, setError] = useState(''); const [busy, setBusy] = useState(false); const [done, setDone] = useState('');
  const load = useCallback(() => {
    api<Plan[]>('/api/v1/plans', { token }).then((p) => setPlan(p[0] ?? null)).catch((e) => setError(e.message));
    api<Wallet>('/api/v1/members/me/wallet', { token }).then(setWallet).catch(() => undefined);
  }, [token]);
  useEffect(load, [load]);
  const lim = reference.contributionLimits;
  const kobo = Math.round(Number(amount) * 100);
  const valid = kobo >= lim.minKobo && kobo <= lim.maxKobo;
  const days = plan && valid ? Math.floor((kobo * plan.periodDays) / plan.amountKobo) : 0;

  async function saveChoice() {
    setBusy(true); setError(''); setDone('');
    try { await api('/api/v1/members/me/profile', { method: 'PUT', token, body: { contribution: { interval, amountKobo: kobo } } }); onSaved(); setDone(`Saved: ${naira(kobo)} ${INTERVAL_WORD[interval]}.`); }
    catch (e) { setError((e as Error).message); } finally { setBusy(false); }
  }
  async function pay() {
    setBusy(true); setError(''); setDone('');
    try {
      const s = await api<Started>('/api/v1/payments', { method: 'POST', token, body: { planCode: plan!.code, amountKobo: kobo } });
      if (s.provider === 'mock') setStarted(s); else window.location.assign(s.authorizationUrl);
    } catch (e) { setError((e as Error).message); } finally { setBusy(false); }
  }
  async function completeTest() {
    if (!started) return;
    setBusy(true); setError('');
    try {
      const r = await api<{ outcome: string }>(`/api/v1/payments/${started.reference}/mock-complete`, { method: 'POST', token });
      setStarted(null); setDone(r.outcome === 'held_for_review' ? 'Payment received. Your cover needs a review before it restarts.' : 'Payment received. Your cover is updated.'); load(); onPaid();
    } catch (e) { setError((e as Error).message); } finally { setBusy(false); }
  }
  return (
    <section className="card" aria-labelledby="pay-h">
      <h2 id="pay-h">Contribute</h2>
      <p>Choose how often and how much. It is up to you.</p>
      <ContributionPicker interval={interval} setInterval={setIntervalV} amount={amount} setAmount={setAmount} limits={lim} />
      {plan && valid && <p role="status">{naira(kobo)} buys about <strong>{days} {days === 1 ? 'day' : 'days'}</strong> of cover.</p>}
      {plan?.status === 'placeholder' && <p className="muted">The price of a day of cover is a placeholder and has not been approved.</p>}
      {!started && (
        <div className="row">
          <button onClick={pay} disabled={busy || !valid || !plan}>{busy ? 'Please wait…' : valid ? `Pay ${naira(kobo)} now` : 'Choose an amount'}</button>
          <button className="secondary" onClick={saveChoice} disabled={busy || !valid}>Remember this choice</button>
        </div>
      )}
      <p className="muted">Automatic reminders and automatic payments are not switched on yet. You pay by pressing the button.</p>
      {started && (
        <div role="group" aria-label="Test payment">
          <p className="note">Test mode: no real money moves. Normally you would be taken to the payment page here.</p>
          <button onClick={completeTest} disabled={busy}>Complete test payment</button>
        </div>
      )}
      <Err text={error} />{done && <p role="status"><strong>{done}</strong></p>}
      {wallet && wallet.payments.length > 0 && (<>
        <p className="muted">Total contributed: {naira(wallet.totalContributedKobo)}</p>
        <table><thead><tr><th>Date</th><th>Amount</th><th>Status</th></tr></thead>
          <tbody>{wallet.payments.slice(0, 5).map((p) => <tr key={p.reference}><td>{p.createdAt.slice(0, 10)}</td><td>{naira(p.amountKobo)}</td><td>{{ initiated: 'Waiting for payment', succeeded: 'Paid', failed: 'Failed', amount_mismatch: 'Amount did not match: under review', held_for_review: 'Received: under review' }[p.status] ?? p.status}</td></tr>)}</tbody></table>
      </>)}
    </section>
  );
}

// ------------------------------------------------------------------ medicines: prescriptions, and the address, asked for only when it is needed
function MedicinesPage({ token, profile, reference, onSaved }: { token: string; profile: Profile; reference: Reference; onSaved: () => void }) {
  const feed = useFeed<Rx[]>(token, '/api/v1/members/me/prescriptions', 15000);
  const [error, setError] = useState(''); const [msg, setMsg] = useState('');
  const rx = feed.data ?? [];
  const waiting = rx.filter((r) => r.status === 'awaiting_address');
  async function rider(deliveryId: string, step: 'picked_up' | 'delivered') {
    setError('');
    try { await api(`/api/v1/members/me/deliveries/${deliveryId}/mock-courier`, { method: 'POST', token, body: { step } }); await feed.refresh(); } catch (err) { setError((err as Error).message); }
  }
  return (
    <>
      {msg && <div className="toast" role="status">{msg}</div>}
      {waiting.length > 0 && (
        <section className="card" aria-labelledby="need-h" style={{ borderColor: 'var(--warn-line)' }}>
          <h2 id="need-h">Where should we send your medicine?</h2>
          <p>Your doctor has prescribed medicine for you. Tell us where you are. We use it to find the nearest pharmacy and, if you want delivery, to bring it to you. It can be your home, your shop or your office.</p>
          <AddressForm token={token} profile={profile} reference={reference} onSaved={async (n) => { setMsg(n > 0 ? `Thank you. ${n} prescription${n > 1 ? 's were' : ' was'} sent to the nearest pharmacy.` : 'Address saved.'); onSaved(); await feed.refresh(); setTimeout(() => setMsg(''), 6000); }} />
        </section>
      )}
      <section className="card" aria-labelledby="meds-h">
        <h2 id="meds-h">Your prescriptions</h2>
        <Err text={error || feed.error} />
        {rx.length === 0 && <p className="muted">No prescriptions yet. When a doctor prescribes medicine, it appears here.</p>}
        {rx.map((r) => (
          <article key={r.id} className="card" aria-label="Prescription">
            <p><strong>{RX_STATUS[r.status] ?? r.status}</strong>{r.controlled ? ' · controlled medicine' : ''}</p>
            <ul>{r.items.map((i, k) => <li key={k}>{i.name} {i.dose}: {i.instructions}</li>)}</ul>
            {r.pharmacy && <p className="muted">Pharmacy: {r.pharmacy.name}, {r.pharmacy.addressText}</p>}
            {r.deliveryInfo && <p>Delivery: {DELIVERY_STATUS[r.deliveryInfo.status] ?? r.deliveryInfo.status}</p>}
            {r.deliveryInfo?.handoverCode && <p>Give this code to the rider only when you have your medicine: <strong aria-label="Handover code">{r.deliveryInfo.handoverCode}</strong></p>}
            {r.deliveryInfo && ['courier_assigned', 'picked_up'].includes(r.deliveryInfo.status) && (
              <div role="group" aria-label="Test rider" className="row"><span className="muted">Test mode rider:</span>
                {r.deliveryInfo.status === 'courier_assigned' && <button className="secondary" onClick={() => rider(r.deliveryInfo!.id, 'picked_up')}>Rider picked up</button>}
                {r.deliveryInfo.status === 'picked_up' && <button className="secondary" onClick={() => rider(r.deliveryInfo!.id, 'delivered')}>Rider delivered</button>}
              </div>)}
          </article>
        ))}
      </section>
      {waiting.length === 0 && (
        <details className="card"><summary>{profile.address ? 'My address on file' : 'Add my address ahead of time'}</summary>
          <AddressForm token={token} profile={profile} reference={reference} onSaved={async () => { setMsg('Address saved.'); onSaved(); setTimeout(() => setMsg(''), 4000); }} />
        </details>
      )}
    </>
  );
}

/** State, town and street, searched across the whole country. What you type stays put: nothing here is overwritten by the page refreshing. */
function AddressForm({ token, profile, reference, onSaved }: { token: string; profile: Profile; reference: Reference; onSaved: (routed: number) => void | Promise<void> }) {
  const [state, setState] = useState(profile.registration?.state ?? '');
  const [town, setTown] = useState(profile.registration?.town ?? '');
  const [street, setStreet] = useState('');
  const [places, setPlaces] = useState<{ lat: number; lon: number; label: string; approximate?: boolean }[] | null>(null);
  const [point, setPoint] = useState<{ lat: number; lon: number; approximate?: boolean } | null>(null);
  const [note, setNote] = useState(''); const [error, setError] = useState(''); const [busy, setBusy] = useState(false);
  const st = reference.states.find((s) => s.name === state);

  async function find() {
    setError(''); setNote(''); setPlaces(null); setPoint(null); setBusy(true);
    try {
      const r = await api<{ available: boolean; places: { lat: number; lon: number; label: string; approximate?: boolean }[] }>('/api/v1/members/me/address/lookup', { method: 'POST', token, body: { query: street.trim(), state, town: town.trim() } });
      if (!r.available) setNote('Map search is not switched on. Use your phone location, or the approximate option below.');
      else if (r.places.length === 0) setNote(`Nothing found in ${state || 'Nigeria'}. Add a landmark or the nearest junction, or use one of the other options below.`);
      else setPlaces(r.places);
    } catch (err) { setError((err as Error).message); } finally { setBusy(false); }
  }
  async function phoneLocation() {
    setError('');
    try {
      const pos = await new Promise<GeolocationPosition>((res, rej) => navigator.geolocation.getCurrentPosition(res, () => rej(new Error('Location was not shared. Try the map search or the approximate option.')), { timeout: 10000 }));
      setPoint({ lat: pos.coords.latitude, lon: pos.coords.longitude }); setNote('Your phone location will be used.');
    } catch (err) { setError((err as Error).message); }
  }
  async function save(e: FormEvent) {
    e.preventDefault(); setBusy(true); setError('');
    try {
      const text = street.trim() + (street.toLowerCase().includes(state.toLowerCase()) ? '' : `, ${town.trim()}, ${state}`);
      const r = await api<{ prescriptionsRouted: number }>('/api/v1/members/me/profile', { method: 'PUT', token, body: { address: { addressText: text, lat: point!.lat, lon: point!.lon, ...(point!.approximate ? { approximate: true } : {}) } } });
      await onSaved(r.prescriptionsRouted); setNote('Saved.');
    } catch (err) { setError((err as Error).message); } finally { setBusy(false); }
  }
  return (
    <form onSubmit={save}>
      {profile.address && <p className="muted">On file: {profile.address.addressText}{profile.address.approximate ? ' (approximate)' : ''}. Fill this in only to change it.</p>}
      <div className="grid2">
        <div><label htmlFor="ad-s">State</label><select id="ad-s" value={state} onChange={(e) => { setState(e.target.value); setPoint(null); setPlaces(null); }}><option value="">Choose…</option>{reference.states.map((s) => <option key={s.name} value={s.name}>{s.name}</option>)}</select></div>
        <div><label htmlFor="ad-t">Town or area</label><input id="ad-t" value={town} onChange={(e) => { setTown(e.target.value); setPoint(null); setPlaces(null); }} placeholder="For example Osogbo" /></div>
      </div>
      <label htmlFor="ad-a">House number, street or landmark</label>
      <input id="ad-a" value={street} onChange={(e) => { setStreet(e.target.value); setPoint(null); setPlaces(null); }} placeholder="12 Station Road, near the market" autoComplete="street-address" />
      <div className="row" style={{ marginTop: 10 }}>
        <button type="button" className="secondary" disabled={busy || street.trim().length < 3 || !state} onClick={find}>Find it on the map</button>
        <button type="button" className="secondary" onClick={phoneLocation}>Use my phone location</button>
        {st && <button type="button" className="secondary" onClick={() => { setPoint({ lat: st.lat, lon: st.lon, approximate: true }); setPlaces(null); setNote(`We will use the centre of ${st.capital} as an approximate position.`); }}>Not on the map? Use the centre of {st.capital}</button>}
      </div>
      <p className="muted">"Find it on the map" sends the words you typed to our map provider. Nothing else is sent.</p>
      {places && <fieldset><legend>Choose the right place</legend>{places.map((pl, i) => (
        <label key={i} className="inline"><input type="radio" name="place" onChange={() => { setPoint({ lat: pl.lat, lon: pl.lon, ...(pl.approximate ? { approximate: true } : {}) }); if (!pl.approximate) setStreet(pl.label); }} /> {pl.label}</label>))}
        {places.some((x) => x.approximate) && <p className="muted">We could not find that exact street, so we offer the town. Keep your street and landmark in the box above: the rider will phone you if they need directions.</p>}</fieldset>}
      {note && <p className="note" role="status">{note}</p>}
      <div className="row" style={{ marginTop: 10 }}><button disabled={busy || !point || street.trim().length < 5}>{busy ? 'Saving…' : 'Save this address'}</button></div>
      <Err text={error} />
    </form>
  );
}

// ------------------------------------------------------------------ lab results
interface LabResult { id: string; tests: string[]; releasedAt: string; results: { code: string; value: string; unit?: string; low?: number; high?: number; flag: string }[] }
const FLAG_TEXT: Record<string, string> = { normal: 'In the usual range', abnormal: 'Outside the usual range', critical: 'Needs urgent attention: your doctor will contact you' };
function LabResultsCard({ token }: { token: string }) {
  const feed = useFeed<LabResult[]>(token, '/api/v1/members/me/lab-results', 20000);
  const items = feed.data ?? [];
  return (
    <section className="card" aria-labelledby="lab-h">
      <h2 id="lab-h">Your lab results</h2>
      {items.length === 0 && <p className="muted">No results yet. When your doctor orders tests and releases the results, they appear here.</p>}
      {items.map((l) => (
        <article key={l.id} className="card" aria-label="Lab result">
          <p className="muted">Released {when(l.releasedAt)}. Your doctor can explain what these mean.</p>
          <table><thead><tr><th>Test</th><th>Result</th><th /></tr></thead>
            <tbody>{l.results.map((v, i) => <tr key={i}><td>{v.code.replace(/_/g, ' ').toLowerCase()}</td><td>{v.value} {v.unit ?? ''}</td><td>{FLAG_TEXT[v.flag] ?? v.flag}</td></tr>)}</tbody></table>
        </article>
      ))}
    </section>
  );
}
