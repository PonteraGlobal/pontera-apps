'use client';

import { useCallback, useEffect, useState, type FormEvent, type ReactNode } from 'react';
import { api } from './api';
import { LicenceCard, LicenceReview, TriageDesk } from './triage';
import { CallRoom } from './member';

/** Poll an endpoint. Errors are shown, never thrown into the page. */
export function useFeed<T>(token: string, path: string, every = 10000) {
  const [data, setData] = useState<T | null>(null);
  const [error, setError] = useState('');
  const refresh = useCallback(async () => {
    try { setData(await api<T>(path, { token })); setError(''); } catch (e) { setError((e as Error).message); }
  }, [token, path]);
  useEffect(() => { void refresh(); const t = setInterval(refresh, every); return () => clearInterval(t); }, [refresh, every]);
  return { data, error, refresh };
}

export function Err({ text }: { text: string }) { return <p className="error" role="alert" aria-live="assertive">{text}</p>; }
export function Pill({ children }: { children: ReactNode }) { return <span className="pill">{children}</span>; }
export const when = (iso: string) => new Date(iso).toLocaleString('en-NG', { dateStyle: 'medium', timeStyle: 'short' });
export const label = (s: string) => s.replace(/_/g, ' ');
const todayIso = () => new Date().toISOString().slice(0, 10);
const plusDays = (n: number) => new Date(Date.now() + n * 864e5).toISOString().slice(0, 10);

// ------------------------------------------------------------------ physician
interface Waiting { id: string; createdAt: string; redFlag: boolean; labels: string[]; status: string; priority: 'emergency' | 'urgent' | 'routine'; triaged: boolean; hasNote: boolean; assignedToMe?: boolean }
interface PatientInfo { forDependant: boolean; name?: string; relationship?: string; ageYears?: number }
const patientLine = (p?: PatientInfo) => (p?.forDependant ? `For ${p.name} (${p.relationship}, ${p.ageYears} years) — the member is the guardian` : 'For the member');
interface Consultation { patient?: PatientInfo; id: string; intakeId: string; channel: string; sessionState: string; startedAt: string }
interface RxRow { id: string; status: string; drugClass: string; controlled: boolean; issuedAt: string; pharmacy: string | null }

export function PhysicianConsole({ token }: { token: string }) {
  const waiting = useFeed<{ items: Waiting[] }>(token, '/api/v1/clinical/waiting');
  const cons = useFeed<Consultation[]>(token, '/api/v1/clinical/consultations');
  const rxs = useFeed<RxRow[]>(token, '/api/v1/clinical/prescriptions');
  const labs = useFeed<LabRow[]>(token, '/api/v1/clinical/lab-orders');
  const [read, setRead] = useState<{ id: string; complaint: string; triageNote: string | null; patient?: PatientInfo } | null>(null);
  const [room, setRoom] = useState<string | null>(null);
  const [error, setError] = useState('');
  const [note, setNote] = useState('');

  async function act(fn: () => Promise<unknown>) {
    setError(''); setNote('');
    try { await fn(); await Promise.all([waiting.refresh(), cons.refresh(), rxs.refresh()]); } catch (e) { setError((e as Error).message); }
  }
  const review = (id: string) => act(async () => { const d = await api<{ complaint: string; triageNote: string | null; patient?: PatientInfo }>(`/api/v1/clinical/waiting/${id}`, { token }); setRead({ id, patient: d.patient, complaint: d.complaint, triageNote: d.triageNote }); });
  const start = (id: string) => act(async () => { await api('/api/v1/clinical/consultations', { method: 'POST', token, body: { intakeId: id } }); setRead(null); });
  const open = (id: string, mode: 'video' | 'voice') => act(() => api(`/api/v1/clinical/consultations/${id}/session`, { method: 'POST', token, body: { mode } }));
  const join = (id: string) => act(async () => {
    const r = await api<{ url: string; live: boolean }>(`/api/v1/clinical/consultations/${id}/join`, { method: 'POST', token });
    if (r.live) window.open(r.url, '_blank', 'noopener,noreferrer'); else setRoom(id);
  });
  const finish = (id: string) => act(() => api(`/api/v1/clinical/consultations/${id}/complete`, { method: 'POST', token }));

  const [showAll, setShowAll] = useState(false);
  const queue = waiting.data?.items ?? [];
  const shown = showAll ? queue : queue.slice(0, 5);
  return (
    <div className="staff two">
      <LicenceCard token={token} body="MDCN" />
      <DutyCard token={token} />
      <section className="card" aria-labelledby="wait-h">
        <h2 id="wait-h">Waiting patients {waiting.data && <Pill>{queue.length}</Pill>}</h2>
        <Err text={error || waiting.error} />
        {note && <p className="muted" role="status">{note}</p>}
        {waiting.data && queue.length === 0 && <p className="muted">Nobody is waiting.</p>}
        {shown.map((w) => (
          <article key={w.id} className="card" aria-label="Waiting patient">
            <p><span className={`pri ${w.priority}`}>{w.priority}</span> {w.assignedToMe ? <strong>Sent to you</strong> : <span className="muted">Open to any doctor</span>} · {w.redFlag ? <strong>{w.labels.join(', ')}</strong> : 'No red flags'} · sent {when(w.createdAt)}{w.triaged ? ' · triaged by a nurse' : ' · not triaged yet'}{w.hasNote ? ' · has a note' : ''}</p>
            {read?.id === w.id && <><p><strong>{patientLine(read.patient)}</strong></p><blockquote>{read.complaint}</blockquote>{read.triageNote && <p className="note"><strong>Nurse's note:</strong> {read.triageNote}</p>}</>}
            <div className="row">
              {read?.id !== w.id && <button className="secondary" onClick={() => review(w.id)}>Read what they wrote</button>}
              <button onClick={() => start(w.id)}>Start consultation</button>
            </div>
          </article>
        ))}
        {queue.length > 5 && <button className="secondary" onClick={() => setShowAll(!showAll)}>{showAll ? 'Show fewer' : `Show all ${queue.length}`}</button>}
        <p className="muted">Emergencies are listed first, then urgent, then the longest wait. You see patients the triage nurse has sent to you, and those sent to "the first doctor who is free".</p>
      </section>

      <section className="card" aria-labelledby="mycon-h">
        <h2 id="mycon-h">My consultations</h2>
        {cons.data?.length === 0 && <p className="muted">No open consultations.</p>}
        {cons.data?.map((c) => (
          <article key={c.id} className="card" aria-label="Consultation">
            <p><strong>{patientLine(c.patient)}</strong><br />Started {when(c.startedAt)} · call: <strong>{c.sessionState === 'none' ? 'not opened' : c.sessionState === 'created' ? `${c.channel} ready, waiting for the patient` : `${c.channel} (${c.sessionState})`}</strong></p>
            {room === c.id && <CallRoom who="You" other="Patient" onLeave={() => setRoom(null)} />}
            <div className="row">
              {c.sessionState === 'none'
                ? (<><button className="secondary" onClick={() => open(c.id, 'video')}>Open video call</button><button className="secondary" onClick={() => open(c.id, 'voice')}>Open voice call</button></>)
                : <button className="secondary" onClick={() => join(c.id)}>Join call</button>}
              <button className="secondary" onClick={() => finish(c.id)}>Finish consultation</button>
            </div>
            <PrescribeForm token={token} consultationId={c.id} onDone={() => Promise.all([rxs.refresh()])} />
            <LabOrderForm token={token} consultationId={c.id} onDone={() => labs.refresh()} />
          </article>
        ))}
      </section>

      <LabOrders token={token} feed={labs} />

      <section className="card span" aria-labelledby="myrx-h">
        <h2 id="myrx-h">My prescriptions</h2>
        {rxs.data?.length === 0 && <p className="muted">None yet.</p>}
        {rxs.data && rxs.data.length > 0 && (
          <table><thead><tr><th>Issued</th><th>Class</th><th>Status</th><th>Pharmacy</th><th /></tr></thead>
            <tbody>{rxs.data.map((r) => (
              <tr key={r.id}><td>{when(r.issuedAt)}</td><td>{label(r.drugClass)}</td><td>{label(r.status)}</td><td>{r.pharmacy ?? '-'}</td>
                <td>{r.status === 'unrouted' && <button className="secondary" onClick={() => act(() => api(`/api/v1/clinical/prescriptions/${r.id}/reroute`, { method: 'POST', token }))}>Try again</button>}
                  {['awaiting_second_approval', 'unrouted', 'routed'].includes(r.status) && <button className="secondary" onClick={() => act(() => api(`/api/v1/clinical/prescriptions/${r.id}/cancel`, { method: 'POST', token }))}>Cancel</button>}</td></tr>))}</tbody></table>
        )}
      </section>
    </div>
  );
}

function PrescribeForm({ token, consultationId, onDone }: { token: string; consultationId: string; onDone: () => unknown }) {
  const [name, setName] = useState('');
  const [dose, setDose] = useState('');
  const [instructions, setInstructions] = useState('');
  const [drugClass, setDrugClass] = useState('non_controlled');
  const [days, setDays] = useState(5);
  const [delivery, setDelivery] = useState(true);
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState('');
  const [err, setErr] = useState('');
  async function submit(e: FormEvent) {
    e.preventDefault(); setBusy(true); setErr(''); setMsg('');
    try {
      const r = await api<{ status: string; pharmacy: string | null }>(`/api/v1/clinical/consultations/${consultationId}/prescriptions`, {
        method: 'POST', token, body: { items: [{ name, dose, instructions }], drugClass, daysSupply: days, refills: 0, delivery },
      });
      setMsg(r.status === 'routed' ? `Sent to ${r.pharmacy}.` : r.status === 'awaiting_address' ? 'Saved. The patient has been asked for their address; the order goes to the nearest pharmacy as soon as they add it.' : r.status === 'awaiting_second_approval' ? 'Waiting for a second approval from the Medical Director.' : `Saved: ${label(r.status)}.`);
      setName(''); setDose(''); setInstructions(''); await onDone();
    } catch (er) { setErr((er as Error).message); } finally { setBusy(false); }
  }
  return (
    <details>
    <summary>Prescribe</summary>
    <form onSubmit={submit} aria-label="Prescribe">
      <label htmlFor={`n-${consultationId}`}>Medicine</label>
      <input id={`n-${consultationId}`} value={name} onChange={(e) => setName(e.target.value)} required />
      <label htmlFor={`d-${consultationId}`}>Dose</label>
      <input id={`d-${consultationId}`} value={dose} onChange={(e) => setDose(e.target.value)} required placeholder="500mg" />
      <label htmlFor={`i-${consultationId}`}>Instructions</label>
      <input id={`i-${consultationId}`} value={instructions} onChange={(e) => setInstructions(e.target.value)} required placeholder="Two tablets, twice daily" />
      <label htmlFor={`c-${consultationId}`}>Class (placeholder policy; no formulary yet)</label>
      <select id={`c-${consultationId}`} value={drugClass} onChange={(e) => setDrugClass(e.target.value)}>
        <option value="non_controlled">Non-controlled</option><option value="controlled_tier_1">Controlled, tier 1</option><option value="controlled_tier_2">Controlled, tier 2</option>
      </select>
      <label htmlFor={`s-${consultationId}`}>Days of supply</label>
      <input id={`s-${consultationId}`} type="number" min={1} max={365} value={days} onChange={(e) => setDays(Number(e.target.value))} />
      <label className="inline"><input type="checkbox" checked={delivery} onChange={(e) => setDelivery(e.target.checked)} /> Deliver to the patient</label>
      <div style={{ marginTop: 8 }}><button disabled={busy}>{busy ? 'Sending…' : 'Send prescription'}</button></div>
      {msg && <p role="status">{msg}</p>}<Err text={err} />
    </form>
    </details>
  );
}

// ------------------------------------------------------------------ medical director
interface Approval { id: string; drugClass: string; daysSupply: number; refills: number; delivery: boolean; issuedAt: string; items: { name: string; dose: string; instructions: string }[] }
export function MedicalDirectorConsole({ token }: { token: string }) {
  const f = useFeed<Approval[]>(token, '/api/v1/clinical/approvals');
  const [error, setError] = useState('');
  async function approve(id: string) {
    setError('');
    try { await api(`/api/v1/clinical/prescriptions/${id}/second-approve`, { method: 'POST', token }); await f.refresh(); } catch (e) { setError((e as Error).message); }
  }
  return (
    <div className="staff two"><DutyRosterCard token={token} /><LicenceReview token={token} /><TriageDesk token={token} canDecide={false} /><section className="card" aria-labelledby="appr-h">
      <h2 id="appr-h">Second approvals {f.data && <Pill>{f.data.length}</Pill>}</h2>
      <Err text={error || f.error} />
      {f.data?.length === 0 && <p className="muted">Nothing waiting for a second approval.</p>}
      {f.data?.map((a) => (
        <article key={a.id} className="card" aria-label="Approval">
          <p><strong>{label(a.drugClass)}</strong> · {a.daysSupply} days · {a.refills} refills · {a.delivery ? 'delivery' : 'collection'} · issued {when(a.issuedAt)}</p>
          <ul>{a.items.map((i, k) => <li key={k}>{i.name} {i.dose}: {i.instructions}</li>)}</ul>
          <button onClick={() => approve(a.id)}>Approve as second clinician</button>
        </article>
      ))}
    </section></div>
  );
}

// ------------------------------------------------------------------ pharmacy
interface PharmRx { id: string; status: string; items: { name: string; dose: string; instructions: string }[]; drugClass: string; controlled: boolean; daysSupply: number; refills: number; delivery: boolean; expiresOn: string; requirements: Record<string, unknown> }
export function PharmacyConsole({ token }: { token: string }) {
  const f = useFeed<PharmRx[]>(token, '/api/v1/pharmacy/prescriptions');
  const [error, setError] = useState('');
  const [reasons, setReasons] = useState<Record<string, string>>({});
  async function act(id: string, step: string, body?: unknown) {
    setError('');
    try { await api(`/api/v1/pharmacy/prescriptions/${id}/${step}`, { method: 'POST', token, body }); await f.refresh(); } catch (e) { setError((e as Error).message); }
  }
  return (
    <div className="staff"><section className="card" aria-labelledby="ph-h">
      <h2 id="ph-h">Orders for your pharmacy {f.data && <Pill>{f.data.length}</Pill>}</h2>
      <p className="muted">You see the medicine and the conditions, never the patient's name, phone or address.</p>
      <Err text={error || f.error} />
      {f.data?.length === 0 && <p className="muted">No orders right now.</p>}
      {f.data?.map((r) => (
        <article key={r.id} className="card" aria-label="Order">
          <p><strong>{label(r.status)}</strong>{r.controlled ? ' · controlled medicine' : ''} · {r.daysSupply} days · {r.delivery ? 'for delivery' : 'for collection'} · expires {r.expiresOn}</p>
          <ul>{r.items.map((i, k) => <li key={k}>{i.name} {i.dose}: {i.instructions}</li>)}</ul>
          {r.controlled && <p className="muted">Conditions: {Object.entries(r.requirements).filter(([, v]) => v === true).map(([k]) => k).join(', ') || 'see policy'}</p>}
          <div className="row">
            {r.status === 'routed' && <button onClick={() => act(r.id, 'verify')}>Verify</button>}
            {r.status === 'verified' && <button onClick={() => act(r.id, 'dispense')}>Dispense</button>}
            {r.status === 'dispensed' && !r.delivery && <button onClick={() => act(r.id, 'collect', { idChecked: true })}>Handed over (ID checked)</button>}
          </div>
          {r.status === 'routed' && (
            <div className="row" style={{ marginTop: 8 }}>
              <input aria-label="Reason for declining" placeholder="Reason for declining" value={reasons[r.id] ?? ''} onChange={(e) => setReasons({ ...reasons, [r.id]: e.target.value })} />
              <button className="secondary" disabled={(reasons[r.id] ?? '').trim().length < 5} onClick={() => act(r.id, 'decline', { reason: reasons[r.id] })}>Decline</button>
            </div>
          )}
        </article>
      ))}
    </section>
    <ReturnsCard token={token} /></div>
  );
}

interface ReturnsData {
  holdDays: number;
  eligible: { id: string; controlled: boolean; delivery: boolean; drugClass: string; reason: string }[];
  recorded: { id: string; controlled: boolean; reason: string; state: string; note: string | null; receivedAt: string; resolvedAt: string | null }[];
}
/** Medicine that comes back: take it in (quarantine), then return it to the supplier or destroy it. It is never put back on the shelf. */
function ReturnsCard({ token }: { token: string }) {
  const f = useFeed<ReturnsData>(token, '/api/v1/pharmacy/returns', 30000);
  const [error, setError] = useState('');
  const [notes, setNotes] = useState<Record<string, string>>({});
  async function act(id: string, step: 'receive' | 'resolve', body?: unknown) {
    setError('');
    try { await api(`/api/v1/pharmacy/returns/${id}/${step}`, { method: 'POST', token, body }); await f.refresh(); } catch (e) { setError((e as Error).message); }
  }
  const quarantined = f.data?.recorded.filter((r) => r.state === 'quarantined') ?? [];
  const closed = f.data?.recorded.filter((r) => r.state !== 'quarantined') ?? [];
  if (f.data && !f.data.eligible.length && !f.data.recorded.length) return null;
  return (
    <section className="card" aria-labelledby="ret-h"><h2 id="ret-h">Medicine that came back</h2>
      <p className="muted">Returned medicine is never put back on the shelf. Keep it apart, then send it back to the supplier or destroy it, and write down what you did.</p>
      <Err text={error || f.error} />
      {f.data?.eligible.map((e) => (
        <article key={e.id} className="card" aria-label="Order to take back">
          <p><strong>{label(e.reason)}</strong>{e.controlled ? ' · controlled medicine' : ''} · {label(e.drugClass)}{e.reason === 'not_collected' ? ` · not collected after ${f.data?.holdDays} days` : ''}</p>
          <button onClick={() => act(e.id, 'receive')}>I have the medicine back (set it apart)</button>
        </article>
      ))}
      {quarantined.map((r) => (
        <article key={r.id} className="card" aria-label="Medicine set apart">
          <p><strong>Set apart</strong>{r.controlled ? ' · controlled medicine' : ''} · since {when(r.receivedAt)}</p>
          <input aria-label="What you did" placeholder={r.controlled ? 'What you did, who witnessed it (10+ characters)' : 'What you did'} value={notes[r.id] ?? ''} onChange={(e) => setNotes({ ...notes, [r.id]: e.target.value })} />
          <div className="row">
            <button disabled={(notes[r.id] ?? '').trim().length < (r.controlled ? 10 : 3)} onClick={() => act(r.id, 'resolve', { outcome: 'returned_to_supplier', note: notes[r.id] })}>Sent back to supplier</button>
            <button className="secondary" disabled={(notes[r.id] ?? '').trim().length < (r.controlled ? 10 : 3)} onClick={() => act(r.id, 'resolve', { outcome: 'destroyed', note: notes[r.id] })}>Destroyed</button>
          </div>
        </article>
      ))}
      {closed.length > 0 && <p className="muted">{closed.length} closed: {closed.slice(0, 5).map((r) => label(r.state)).join(', ')}</p>}
    </section>
  );
}

// ------------------------------------------------------------------ network manager
interface Pharmacy { id: string; name: string; licenceNo: string; licenceExpiresOn: string; state: string; status: string; statusReason: string | null; credentialsVerified: boolean; controlledAuthorisedUntil: string | null; agreementValidUntil: string | null }
export function NetworkConsole({ token }: { token: string }) {
  const f = useFeed<Pharmacy[]>(token, '/api/v1/network/pharmacies');
  const [error, setError] = useState('');
  const [form, setForm] = useState({ name: '', licenceNo: '', licenceExpiresOn: plusDays(365), addressText: '', state: 'Lagos', lat: '6.5244', lon: '3.3792' });
  const [reason, setReason] = useState<Record<string, string>>({});
  async function act(fn: () => Promise<unknown>) { setError(''); try { await fn(); await f.refresh(); } catch (e) { setError((e as Error).message); } }
  const create = (e: FormEvent) => { e.preventDefault(); return act(() => api('/api/v1/network/pharmacies', { method: 'POST', token, body: { ...form, lat: Number(form.lat), lon: Number(form.lon) } })); };
  const post = (id: string, step: string, body?: unknown) => act(() => api(`/api/v1/network/pharmacies/${id}/${step}`, { method: 'POST', token, body }));
  const setF = (k: keyof typeof form) => (e: { target: { value: string } }) => setForm({ ...form, [k]: e.target.value });
  return (
    <div className="staff two">
      <section className="card" aria-labelledby="net-h">
        <h2 id="net-h">Pharmacy network {f.data && <Pill>{f.data.length}</Pill>}</h2>
        <Err text={error || f.error} />
        {f.data?.map((p) => (
          <article key={p.id} className="card" aria-label="Pharmacy">
            <p><strong>{p.name}</strong> · {p.state} · <Pill>{label(p.status)}</Pill>{p.statusReason ? ` (${p.statusReason})` : ''}</p>
            <p className="muted">Licence {p.licenceNo}, expires {p.licenceExpiresOn} · credentials {p.credentialsVerified ? 'verified' : 'not verified'} · agreement until {p.agreementValidUntil ?? 'none'}{p.controlledAuthorisedUntil ? ` · controlled authorised until ${p.controlledAuthorisedUntil}` : ''}</p>
            <div className="row">
              {!p.credentialsVerified && <button className="secondary" onClick={() => post(p.id, 'verify-credentials')}>Verify credentials</button>}
              {!p.agreementValidUntil && <button className="secondary" onClick={() => post(p.id, 'agreement', { termsVersion: 'pharmacy-terms-placeholder-v0', signedByName: 'Pharmacy representative', signedOn: todayIso(), validUntil: plusDays(365), evidenceRef: 'DEMO-AGREEMENT' })}>Record agreement (demo, 1 year)</button>}
              {p.status === 'active' && <button className="secondary" onClick={() => post(p.id, 'controlled-authorisation', { reference: 'DEMO-CTRL', validUntil: plusDays(180) })}>Authorise controlled (demo)</button>}
            </div>
            {['active', 'suspended'].includes(p.status) && (
              <div className="row" style={{ marginTop: 8 }}>
                <input aria-label="Reason" placeholder="Reason" value={reason[p.id] ?? ''} onChange={(e) => setReason({ ...reason, [p.id]: e.target.value })} />
                <button className="secondary" disabled={(reason[p.id] ?? '').trim().length < 5} onClick={() => post(p.id, p.status === 'active' ? 'suspend' : 'reactivate', { reason: reason[p.id] })}>{p.status === 'active' ? 'Suspend' : 'Reactivate'}</button>
              </div>
            )}
          </article>
        ))}
      </section>
      <section className="card" aria-labelledby="add-h">
        <h2 id="add-h">Add a pharmacy</h2>
        <form onSubmit={create}>
          <label htmlFor="pn">Name</label><input id="pn" value={form.name} onChange={setF('name')} required />
          <label htmlFor="pl">Licence number</label><input id="pl" value={form.licenceNo} onChange={setF('licenceNo')} required />
          <label htmlFor="pe">Licence expires</label><input id="pe" type="date" value={form.licenceExpiresOn} onChange={setF('licenceExpiresOn')} required />
          <label htmlFor="pa">Address</label><input id="pa" value={form.addressText} onChange={setF('addressText')} required />
          <label htmlFor="ps">State</label><input id="ps" value={form.state} onChange={setF('state')} required />
          <div className="row"><div><label htmlFor="pla">Latitude</label><input id="pla" value={form.lat} onChange={setF('lat')} /></div><div><label htmlFor="plo">Longitude</label><input id="plo" value={form.lon} onChange={setF('lon')} /></div></div>
          <p className="muted">A pharmacy only goes live after its credentials are verified and an agreement is recorded.</p>
          <button>Add pharmacy</button>
        </form>
      </section>
    </div>
  );
}

// ------------------------------------------------------------------ operations
interface Delivery { id: string; status: string; failureCount: number; courier: string | null; pharmacy: string; createdAt: string; updatedAt: string }
export function OperationsConsole({ token }: { token: string }) {
  const f = useFeed<Delivery[]>(token, '/api/v1/operations/deliveries');
  const net = useFeed<Pharmacy[]>(token, '/api/v1/network/pharmacies');
  const [error, setError] = useState('');
  async function recover(id: string, action: 'retry' | 'to-collection') {
    setError('');
    try { await api(`/api/v1/operations/deliveries/${id}/${action}`, { method: 'POST', token }); await f.refresh(); } catch (e) { setError((e as Error).message); }
  }
  return (
    <div className="staff two">
      <section className="card" aria-labelledby="ops-h">
        <h2 id="ops-h">Deliveries {f.data && <Pill>{f.data.length}</Pill>}</h2>
        <p className="muted">No patient details are shown here.</p>
        <Err text={error || f.error} />
        {f.data?.length === 0 && <p className="muted">No deliveries yet.</p>}
        {f.data && f.data.length > 0 && (
          <table><thead><tr><th>Updated</th><th>Pharmacy</th><th>Status</th><th>Courier</th><th>Failures</th><th /></tr></thead>
            <tbody>{f.data.map((d) => <tr key={d.id}><td>{when(d.updatedAt)}</td><td>{d.pharmacy}</td><td>{label(d.status)}</td><td>{d.courier ?? '-'}</td><td>{d.failureCount}</td>
              <td>{d.status === 'failed' && <>
                <button className="secondary" onClick={() => recover(d.id, 'retry')}>Try again</button>
                <button className="secondary" onClick={() => recover(d.id, 'to-collection')}>Collect from pharmacy instead</button></>}</td></tr>)}</tbody></table>
        )}
        <p className="muted">Trying again is limited to 3 failures. "Collect from pharmacy" is not offered for controlled medicines, which need handling by hand (the rules for returned medicine are not decided).</p>
      </section>
      <section className="card" aria-labelledby="opsn-h">
        <h2 id="opsn-h">Pharmacies</h2>
        <Err text={net.error} />
        {net.data && <table><thead><tr><th>Name</th><th>State</th><th>Status</th></tr></thead>
          <tbody>{net.data.map((p) => <tr key={p.id}><td>{p.name}</td><td>{p.state}</td><td>{label(p.status)}{p.statusReason ? ` (${p.statusReason})` : ''}</td></tr>)}</tbody></table>}
      </section>
    </div>
  );
}

// ------------------------------------------------------------------ lab orders (physician)
interface LabRow { id: string; tests: string[]; status: string; critical: boolean; orderedAt: string; resultedAt: string | null; releasedAt: string | null }
interface LabValue { code: string; value: string; unit?: string; low?: number; high?: number; flag: string }

function LabOrderForm({ token, consultationId, onDone }: { token: string; consultationId: string; onDone: () => unknown }) {
  const cat = useFeed<{ code: string; name: string }[]>(token, '/api/v1/clinical/lab-catalogue', 600000);
  const [picked, setPicked] = useState<string[]>([]);
  const [msg, setMsg] = useState(''); const [err, setErr] = useState('');
  async function submit(e: FormEvent) {
    e.preventDefault(); setErr(''); setMsg('');
    try { await api(`/api/v1/clinical/consultations/${consultationId}/lab-orders`, { method: 'POST', token, body: { tests: picked } }); setMsg('Order sent to the lab.'); setPicked([]); await onDone(); }
    catch (er) { setErr((er as Error).message); }
  }
  return (
    <details>
      <summary>Order lab tests</summary>
      <form onSubmit={submit} aria-label="Order lab tests">
        {cat.data?.map((t) => (
          <label key={t.code} className="inline"><input type="checkbox" checked={picked.includes(t.code)} onChange={(e) => setPicked(e.target.checked ? [...picked, t.code] : picked.filter((x) => x !== t.code))} /> {t.name}</label>))}
        <p className="muted">Test list is a placeholder until the Medical Director approves a catalogue.</p>
        <button disabled={picked.length === 0}>Send to lab</button>
        {msg && <p role="status">{msg}</p>}<Err text={err} />
      </form>
    </details>
  );
}

function LabOrders({ token, feed }: { token: string; feed: { data: LabRow[] | null; error: string; refresh: () => Promise<void> } }) {
  const [open, setOpen] = useState<{ id: string; results: LabValue[] | null } | null>(null);
  const [error, setError] = useState('');
  async function act(fn: () => Promise<unknown>) { setError(''); try { await fn(); await feed.refresh(); } catch (e) { setError((e as Error).message); } }
  const view = (id: string) => act(async () => { const d = await api<{ results: LabValue[] | null }>(`/api/v1/clinical/lab-orders/${id}`, { token }); setOpen({ id, results: d.results }); });
  const release = (id: string) => act(() => api(`/api/v1/clinical/lab-orders/${id}/release`, { method: 'POST', token }));
  const mock = (id: string, critical: boolean) => act(() => api(`/api/v1/clinical/lab-orders/${id}/mock-result`, { method: 'POST', token, body: { critical } }));
  return (
    <section className="card span" aria-labelledby="lab-h">
      <h2 id="lab-h">Lab orders {feed.data && <Pill>{feed.data.length}</Pill>}</h2>
      <Err text={error || feed.error} />
      {feed.data?.length === 0 && <p className="muted">No lab orders yet.</p>}
      {feed.data && feed.data.length > 0 && (
        <table><thead><tr><th>Ordered</th><th>Tests</th><th>Status</th><th /></tr></thead>
          <tbody>{feed.data.map((l) => (
            <tr key={l.id}><td>{when(l.orderedAt)}</td><td>{l.tests.join(', ')}</td>
              <td>{label(l.status)}{l.critical ? ' · CRITICAL' : ''}</td>
              <td>
                {['resulted', 'released'].includes(l.status) && <button className="secondary" onClick={() => view(l.id)}>View result</button>}
                {l.status === 'resulted' && <button onClick={() => release(l.id)}>Release to patient</button>}
                {l.status === 'sent' && (<><button className="secondary" onClick={() => mock(l.id, false)}>Test lab: normal</button><button className="secondary" onClick={() => mock(l.id, true)}>Test lab: critical</button></>)}
              </td></tr>))}</tbody></table>
      )}
      {open?.results && (
        <div role="region" aria-label="Lab result">
          <table><thead><tr><th>Test</th><th>Value</th><th>Range</th><th>Flag</th></tr></thead>
            <tbody>{open.results.map((v, i) => <tr key={i}><td>{v.code}</td><td>{v.value} {v.unit ?? ''}</td><td>{v.low ?? ''}{v.low !== undefined || v.high !== undefined ? ' to ' : ''}{v.high ?? ''}</td><td>{v.flag}</td></tr>)}</tbody></table>
        </div>
      )}
    </section>
  );
}

// ------------------------------------------------------------------ finance (display only)
interface Held { reference: string; amountKobo: number; status: string; createdAt: string; settledAt: string | null }

export function FinanceConsole({ token }: { token: string }) {
  const held = useFeed<Held[]>(token, '/api/v1/finance/payments/held', 20000);
  const naira = (k: number) => `₦${(k / 100).toLocaleString('en-NG')}`;
  const why: Record<string, string> = {
    held_for_review: 'Paid after the grace period. Cover has NOT been restored; the insurer must decide.',
    amount_mismatch: 'The amount or currency differs from what was asked for. Nothing was credited.',
  };
  return (
    <div className="staff">
      <section className="card" aria-labelledby="held-h"><h2 id="held-h">Payments on hold {held.data && <Pill>{held.data.length}</Pill>}</h2>
        <Err text={held.error} />
        {held.data?.length === 0 && <p className="muted">Nothing on hold.</p>}
        {held.data && held.data.length > 0 && (
          <table><thead><tr><th>Received</th><th>Reference</th><th>Amount</th><th>Why it is held</th></tr></thead>
            <tbody>{held.data.map((h) => <tr key={h.reference}><td>{when(h.settledAt ?? h.createdAt)}</td><td>{h.reference}</td><td>{naira(h.amountKobo)}</td><td>{why[h.status] ?? label(h.status)}</td></tr>)}</tbody></table>
        )}
        <p className="muted">This list is for looking only. Releasing, refunding or restoring cover are not built, because the rules for them are not decided (finance and insurer, finding F-54). Members are not named here.</p>
      </section>
    </div>
  );
}

// ------------------------------------------------------------------ duty roster
export function DutyCard({ token }: { token: string }) {
  const st = useFeed<{ onDuty: boolean; until: string | null; upcoming?: { id: string; from: string; until: string }[] }>(token, '/api/v1/clinical/duty/me', 30000);
  const [hours, setHours] = useState(8); const [planAt, setPlanAt] = useState(''); const [error, setError] = useState('');
  async function call(path: string, body?: unknown) { setError(''); try { await api(`/api/v1/clinical/duty/${path}`, { method: 'POST', token, body }); await st.refresh(); } catch (e) { setError((e as Error).message); } }
  return (
    <section className="card" aria-labelledby="duty-h"><h2 id="duty-h">Your duty {st.data?.onDuty && <Pill>on duty until {when(st.data.until!)}</Pill>}</h2>
      <p className="muted">Urgent alerts go to whoever is on duty. If nobody is on duty, they go to everyone.</p>
      <Err text={error || st.error} />
      <div className="row">
        <label htmlFor="duty-h-n" style={{ margin: 0 }}>Hours</label>
        <select id="duty-h-n" value={hours} onChange={(e) => setHours(Number(e.target.value))} style={{ width: 'auto' }}>{[2, 4, 8, 12].map((n) => <option key={n} value={n}>{n}</option>)}</select>
        <button onClick={() => call('start', { hours })}>{st.data?.onDuty ? 'Change my shift' : 'Go on duty'}</button>
        {st.data?.onDuty && <button className="secondary" onClick={() => call('end')}>Finish duty now</button>}
      </div>
      <div className="row" style={{ marginTop: 10 }}>
        <label htmlFor="duty-plan" style={{ margin: 0 }}>Plan a shift ahead (up to 14 days) — starts</label>
        <input id="duty-plan" type="datetime-local" value={planAt} onChange={(e) => setPlanAt(e.target.value)} style={{ width: 'auto' }} />
        <button className="secondary" disabled={!planAt} onClick={async () => { await call('start', { hours, startsAt: new Date(planAt).toISOString() }); setPlanAt(''); }}>Plan this shift ({hours} hours)</button>
      </div>
      {st.data?.upcoming?.map((u) => (
        <p key={u.id} className="muted">Planned: {when(u.from)} to {when(u.until)} <button className="secondary" onClick={() => call('cancel-planned', { id: u.id })}>Cancel</button></p>
      ))}
    </section>
  );
}

export function DutyRosterCard({ token }: { token: string }) {
  const r = useFeed<{ items: { role: string; from: string; until: string; phone: string }[]; uncovered: string[]; thin?: string[]; minOnDuty?: number }>(token, '/api/v1/clinical/duty/roster', 30000);
  return (
    <section className="card" aria-labelledby="roster-h"><h2 id="roster-h">Who is on duty {r.data && <Pill>{r.data.items.length}</Pill>}</h2>
      <Err text={r.error} />
      {r.data?.thin?.map((u) => <p key={u} className="muted" role="status">Only one person is on duty as {label(u)}; we suggest at least {r.data?.minOnDuty}.</p>)}
      {r.data?.uncovered.map((u) => <p key={u} className="error" role="status">Nobody is on duty as {label(u)}. Alerts go to everyone with that role.</p>)}
      {r.data && r.data.items.length > 0 && <table><thead><tr><th>Role</th><th>Phone</th><th>Until</th></tr></thead>
        <tbody>{r.data.items.map((i, k) => <tr key={k}><td>{label(i.role)}</td><td>{i.phone}</td><td>{when(i.until)}</td></tr>)}</tbody></table>}
    </section>
  );
}
