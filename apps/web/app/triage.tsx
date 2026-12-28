'use client';

import { useState, type FormEvent } from 'react';
import { api } from './api';
import { Err, Pill, useFeed } from './staff';

// ------------------------------------------------------------------ the triage desk (nurse)
interface Board {
  items: { id: string; createdAt: string; waitingMinutes: number; priority: 'emergency' | 'urgent' | 'routine'; triaged: boolean; redFlag: boolean; labels: string[]; assignedTo: string | null; hasNote: boolean }[];
  doctors: { id: string; name: string; until: string; openConsultations: number; licensed: boolean }[];
  counts: { untriaged: number; emergency: number; total: number };
  minutesPerConsultation: number;
}

export function TriageDesk({ token, canDecide = true }: { token: string; canDecide?: boolean }) {
  const feed = useFeed<Board>(token, '/api/v1/clinical/triage/board', 6000);
  const [open, setOpen] = useState<{ id: string; complaint: string } | null>(null);
  const [priority, setPriority] = useState<'emergency' | 'urgent' | 'routine'>('routine');
  const [doctor, setDoctor] = useState(''); const [note, setNote] = useState('');
  const [error, setError] = useState(''); const [msg, setMsg] = useState(''); const [busy, setBusy] = useState(false);
  const b = feed.data;

  async function read(id: string, suggested: 'emergency' | 'urgent' | 'routine') {
    setError(''); setMsg('');
    try { const d = await api<{ complaint: string }>(`/api/v1/clinical/waiting/${id}`, { token }); setOpen({ id, complaint: d.complaint }); setPriority(suggested); setDoctor(''); setNote(''); }
    catch (e) { setError((e as Error).message); }
  }
  async function send(e: FormEvent) {
    e.preventDefault(); if (!open) return; setBusy(true); setError('');
    try {
      await api(`/api/v1/clinical/triage/${open.id}`, { method: 'POST', token, body: { priority, doctorId: doctor || null, ...(note.trim() ? { note: note.trim() } : {}) } });
      setMsg(`Sent on as ${priority}${doctor ? ` to ${b?.doctors.find((d) => d.id === doctor)?.name ?? 'the chosen doctor'}` : ' to the first doctor free'}.`); setOpen(null); await feed.refresh();
    } catch (err) { setError((err as Error).message); } finally { setBusy(false); }
  }

  return (
    <section className="card span" aria-labelledby="tri-h">
      <h2 id="tri-h">Triage desk {b && <Pill>{b.counts.total} waiting</Pill>}</h2>
      {b && (
        <div className="row" style={{ marginBottom: 8 }}>
          <span className="badge">{b.counts.untriaged} not yet triaged</span>
          <span className={`badge ${b.counts.emergency ? 'bad' : 'good'}`}>{b.counts.emergency} emergency</span>
          <span className={`badge ${b.doctors.length ? 'good' : 'bad'}`}>{b.doctors.length} {b.doctors.length === 1 ? 'doctor' : 'doctors'} on duty</span>
        </div>
      )}
      {b && b.doctors.length === 0 && <p className="note">No doctor is on duty. Patients stay in the queue. Ask the Medical Director to arrange cover.</p>}
      <Err text={error || feed.error} />{msg && <p role="status"><strong>{msg}</strong></p>}
      {b && b.items.length === 0 && <p className="muted">Nobody is waiting.</p>}
      {b && b.items.length > 0 && (
        <table><thead><tr><th>Priority</th><th>Waiting</th><th>Concern</th><th>Status</th><th /></tr></thead>
          <tbody>{b.items.map((i) => (
            <tr key={i.id}>
              <td><span className={`pri ${i.priority}`}>{i.priority}</span></td>
              <td>{i.waitingMinutes} min</td>
              <td>{i.redFlag ? <strong>{i.labels.join(', ')}</strong> : 'Routine'}</td>
              <td>{i.triaged ? `Sent${i.assignedTo ? ` to ${i.assignedTo}` : ' to any doctor'}` : 'Needs triage'}</td>
              <td><button className="secondary" onClick={() => read(i.id, i.priority)}>{i.triaged ? 'Review' : 'Triage'}</button></td>
            </tr>))}</tbody></table>
      )}
      {open && (
        <div className="card" role="dialog" aria-label="Triage a patient">
          <p className="muted">The patient wrote (opening this is recorded in the audit log):</p>
          <blockquote>{open.complaint}</blockquote>
          {canDecide ? (
            <form onSubmit={send}>
              <p style={{ margin: '8px 0 0', fontWeight: 600 }}>How urgent is it?</p>
              <div className="chips" role="radiogroup" aria-label="Priority">{(['emergency', 'urgent', 'routine'] as const).map((p) => (
                <button key={p} type="button" role="radio" aria-checked={priority === p} className={`chip ${priority === p ? 'on' : ''}`} onClick={() => setPriority(p)}>{p[0].toUpperCase() + p.slice(1)}</button>))}</div>
              <label htmlFor="tri-d">Send to</label>
              <select id="tri-d" value={doctor} onChange={(e) => setDoctor(e.target.value)}>
                <option value="">The first doctor who is free</option>
                {b?.doctors.filter((d) => d.licensed).map((d) => <option key={d.id} value={d.id}>{d.name} ({d.openConsultations} open now)</option>)}
              </select>
              <label htmlFor="tri-n">Note for the doctor (optional, kept private)</label>
              <textarea id="tri-n" value={note} onChange={(e) => setNote(e.target.value)} maxLength={500} style={{ minHeight: 80 }} placeholder="For example: also check blood pressure; patient is pregnant" />
              <div className="row" style={{ marginTop: 10 }}><button disabled={busy}>{busy ? 'Sending…' : 'Send to doctor'}</button><button type="button" className="secondary" onClick={() => setOpen(null)}>Close</button></div>
            </form>
          ) : <button className="secondary" onClick={() => setOpen(null)}>Close</button>}
        </div>
      )}
      <p className="muted">Emergencies are seen first, then urgent, then the longest wait. Patients see their place in line and a rough wait (about {b?.minutesPerConsultation ?? 10} minutes per consultation, a placeholder).</p>
    </section>
  );
}

// ------------------------------------------------------------------ practising licence (doctor and nurse)
interface MyLicences {
  items: { id: string; role: string; body: string; number: string; issuedOn: string; expiresOn: string; status: string; note: string | null; inDate: boolean; daysLeft: number }[];
  practising: boolean; expiresOn: string | null; renewSoon: boolean; warnDays: number;
}
const LIC_STATUS: Record<string, string> = { pending: 'Waiting for the Medical Director', verified: 'Verified', rejected: 'Not accepted', revoked: 'Withdrawn' };

export function LicenceCard({ token, body }: { token: string; body: string }) {
  const feed = useFeed<MyLicences>(token, '/api/v1/clinical/licence/me', 30000);
  const [no, setNo] = useState(''); const [issued, setIssued] = useState(''); const [expires, setExpires] = useState(''); const [ref, setRef] = useState('');
  const [error, setError] = useState(''); const [msg, setMsg] = useState(''); const [busy, setBusy] = useState(false);
  const d = feed.data;
  async function submit(e: FormEvent) {
    e.preventDefault(); setBusy(true); setError(''); setMsg('');
    try { await api('/api/v1/clinical/licence', { method: 'POST', token, body: { licenceNo: no.trim(), issuedOn: issued, expiresOn: expires, ...(ref.trim() ? { evidenceRef: ref.trim() } : {}) } }); setMsg('Sent. The Medical Director will check it.'); setNo(''); setIssued(''); setExpires(''); setRef(''); await feed.refresh(); }
    catch (err) { setError((err as Error).message); } finally { setBusy(false); }
  }
  return (
    <section className="card" aria-labelledby="lic-h">
      <h2 id="lic-h">My practising licence {d && <span className={`badge ${d.practising ? (d.renewSoon ? '' : 'good') : 'bad'}`}>{d.practising ? (d.renewSoon ? 'Renew soon' : 'In date') : 'Not valid'}</span>}</h2>
      <Err text={feed.error} />
      {d && !d.practising && <p className="note">You cannot go on duty, start consultations or prescribe until you have a verified licence that is in date. Submit yours below.</p>}
      {d?.renewSoon && <p className="note">Your licence expires on <strong>{d.expiresOn}</strong>. Submit the renewed one before then so you are not stopped.</p>}
      {d && d.items.length > 0 && (
        <table><thead><tr><th>Number</th><th>Valid</th><th>Status</th></tr></thead>
          <tbody>{d.items.map((l) => <tr key={l.id}><td>{l.body} {l.number}</td><td>{l.issuedOn} to {l.expiresOn}{l.status === 'verified' && !l.inDate ? ' (expired)' : ''}</td><td>{LIC_STATUS[l.status] ?? l.status}{l.note ? `: ${l.note}` : ''}</td></tr>)}</tbody></table>
      )}
      <details open={!!d && !d.practising}><summary>{d?.items.length ? 'Submit a renewed licence' : 'Submit my licence'}</summary>
        <form onSubmit={submit}>
          <label htmlFor="lic-n">{body} licence number</label><input id="lic-n" value={no} onChange={(e) => setNo(e.target.value)} required />
          <div className="grid2">
            <div><label htmlFor="lic-i">Issued on</label><input id="lic-i" type="date" value={issued} onChange={(e) => setIssued(e.target.value)} required /></div>
            <div><label htmlFor="lic-e">Expires on</label><input id="lic-e" type="date" value={expires} onChange={(e) => setExpires(e.target.value)} required /></div>
          </div>
          <label htmlFor="lic-r">Where the certificate is kept (reference, optional)</label><input id="lic-r" value={ref} onChange={(e) => setRef(e.target.value)} placeholder="Folder or file name" />
          <p className="muted">Licences are renewed every year. Only the last four characters of the number are ever shown on screen.</p>
          <button disabled={busy || !no || !issued || !expires}>{busy ? 'Sending…' : 'Send for checking'}</button>
        </form>
      </details>
      <Err text={error} />{msg && <p role="status"><strong>{msg}</strong></p>}
    </section>
  );
}

// ------------------------------------------------------------------ licence review (Medical Director)
interface Review { items: { id: string; role: string; body: string; phone: string; number: string; issuedOn: string; expiresOn: string; status: string; evidenceRef: string | null; daysLeft: number; expired: boolean; expiringSoon: boolean }[]; warnDays: number }

export function LicenceReview({ token }: { token: string }) {
  const feed = useFeed<Review>(token, '/api/v1/clinical/licence/review', 15000);
  const [error, setError] = useState(''); const [reason, setReason] = useState<Record<string, string>>({});
  async function decide(id: string, decision: 'verified' | 'rejected' | 'revoked') {
    setError('');
    try { await api(`/api/v1/clinical/licence/${id}/decision`, { method: 'POST', token, body: { decision, ...(reason[id]?.trim() ? { note: reason[id].trim() } : {}) } }); await feed.refresh(); }
    catch (e) { setError((e as Error).message); }
  }
  const items = feed.data?.items ?? [];
  const pending = items.filter((i) => i.status === 'pending');
  const flagged = items.filter((i) => i.status === 'verified' && (i.expired || i.expiringSoon));
  return (
    <section className="card span" aria-labelledby="lr-h">
      <h2 id="lr-h">Practising licences {pending.length > 0 && <span className="badge bad">{pending.length} to check</span>}</h2>
      <Err text={error || feed.error} />
      {items.length === 0 && <p className="muted">No licences submitted yet.</p>}
      {flagged.length > 0 && <p className="note">{flagged.length} verified {flagged.length === 1 ? 'licence is' : 'licences are'} expired or expire within {feed.data?.warnDays} days.</p>}
      {items.length > 0 && (
        <table><thead><tr><th>Who</th><th>Licence</th><th>Valid</th><th>Status</th><th /></tr></thead>
          <tbody>{items.map((l) => (
            <tr key={l.id}>
              <td>{l.role.replace('_', ' ')} {l.phone}</td><td>{l.body} {l.number}{l.evidenceRef ? ` (${l.evidenceRef})` : ''}</td>
              <td>{l.issuedOn} to {l.expiresOn}<br /><span className={`badge ${l.expired ? 'bad' : l.expiringSoon ? '' : 'good'}`}>{l.expired ? 'Expired' : `${l.daysLeft} days left`}</span></td>
              <td>{l.status}</td>
              <td>
                <input aria-label="Reason (needed to reject or withdraw)" placeholder="Reason" value={reason[l.id] ?? ''} onChange={(e) => setReason({ ...reason, [l.id]: e.target.value })} style={{ marginBottom: 6, minWidth: 140 }} />
                <div className="row">
                  {l.status === 'pending' && <><button onClick={() => decide(l.id, 'verified')}>Verify</button><button className="secondary" onClick={() => decide(l.id, 'rejected')}>Reject</button></>}
                  {l.status === 'verified' && <button className="secondary" onClick={() => decide(l.id, 'revoked')}>Withdraw</button>}
                </div>
              </td>
            </tr>))}</tbody></table>
      )}
      <p className="muted">Check the certificate against the issuing body's register before you verify.</p>
    </section>
  );
}
