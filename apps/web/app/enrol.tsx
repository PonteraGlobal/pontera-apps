'use client';

import { useCallback, useEffect, useRef, useState, type FormEvent, type ReactNode } from 'react';
import { api, ApiError } from './api';
import { hasQueue, save as saveQueue, unlock as unlockQueue, type QueuedItem, type Unlocked } from './offline-queue';
import { Err, Pill, label, useFeed, when } from './staff';

// ------------------------------------------------------------------ member: consent centre
interface ConsentItem { purpose: string; title: string; text: string; required: boolean; granted: boolean; at: string | null; method: string | null }

export function ConsentCard({ token }: { token: string }) {
  const feed = useFeed<{ wordingStatus: string; items: ConsentItem[] }>(token, '/api/v1/members/me/consents', 60000);
  const [error, setError] = useState('');
  async function set(purpose: string, granted: boolean) {
    setError('');
    try { await api(`/api/v1/members/me/consents/${purpose}`, { method: 'PUT', token, body: { granted } }); await feed.refresh(); } catch (e) { setError((e as Error).message); }
  }
  const items = feed.data?.items.filter((i) => i.purpose !== 'group_status_sharing');
  return (
    <details className="card">
      <summary><h2 style={{ display: 'inline' }}>Your permissions</h2></summary>
      <p className="muted">Choose what Pontera may do. You can change your mind at any time. ({feed.data?.wordingStatus ?? 'wording not loaded'}.)</p>
      <Err text={error || feed.error} />
      {items?.map((i) => (
        <div key={i.purpose} className="row" style={{ justifyContent: 'space-between', alignItems: 'flex-start' }}>
          <div style={{ flex: 1, minWidth: 220 }}><strong>{i.title}</strong><br /><span className="muted">{i.text}</span>
            {i.at && <><br /><span className="muted">Last changed {when(i.at)}{i.method && i.method !== 'self' ? ` (recorded by an agent, ${label(i.method)})` : ''}</span></>}</div>
          <button className="secondary" onClick={() => set(i.purpose, !i.granted)} aria-pressed={i.granted}>{i.granted ? 'Allowed. Turn off' : 'Not allowed. Turn on'}</button>
        </div>
      ))}
    </details>
  );
}

/** Shows its children only once the member has agreed to care. Until then, a plain first-time agreement card. */
export function ConsentGate({ token, children }: { token: string; children: ReactNode }) {
  const feed = useFeed<{ items: ConsentItem[] }>(token, '/api/v1/members/me/consents', 30000);
  const [extra, setExtra] = useState<string[]>([]);
  const [error, setError] = useState('');
  if (!feed.data) return null;
  if (feed.data.items.find((i) => i.purpose === 'care_delivery')?.granted) return <>{children}</>;
  const optional = feed.data.items.filter((i) => !i.required && i.purpose !== 'group_status_sharing' && ['contact_sms', 'ai_processing'].includes(i.purpose));
  async function agree(e: FormEvent) {
    e.preventDefault(); setError('');
    try {
      for (const p of ['care_delivery', ...extra]) await api(`/api/v1/members/me/consents/${p}`, { method: 'PUT', token, body: { granted: true } });
      await feed.refresh();
    } catch (er) { setError((er as Error).message); }
  }
  return (
    <section className="card" aria-labelledby="gate-h"><h2 id="gate-h">Before you tell us about a health problem</h2>
      <form onSubmit={agree}>
        <p>{feed.data.items.find((i) => i.purpose === 'care_delivery')?.text}</p>
        {optional.map((i) => <label key={i.purpose} className="inline" style={{ alignItems: 'flex-start' }}>
          <input type="checkbox" checked={extra.includes(i.purpose)} onChange={() => setExtra(extra.includes(i.purpose) ? extra.filter((x) => x !== i.purpose) : [...extra, i.purpose])} /><span>{i.text} <em>(optional)</em></span></label>)}
        <p className="muted">You can change these any time under "Your permissions". The wording shown is a placeholder until it has been approved.</p>
        <button>I agree</button><Err text={error} />
      </form>
    </section>
  );
}

// ------------------------------------------------------------------ member: dependants
interface Dep { id: string; fullName: string; relationship: string; ageYears: number; needsOwnConsent: boolean }

export function DependantsCard({ token }: { token: string }) {
  const feed = useFeed<{ limit: number; items: Dep[] }>(token, '/api/v1/members/me/dependants', 60000);
  const [f, setF] = useState({ fullName: '', bornOn: '', relationship: 'child', ok: false });
  const [error, setError] = useState('');
  async function add(e: FormEvent) {
    e.preventDefault(); setError('');
    try { await api('/api/v1/members/me/dependants', { method: 'POST', token, body: { fullName: f.fullName, bornOn: f.bornOn, relationship: f.relationship, guardianConsent: f.ok } }); setF({ fullName: '', bornOn: '', relationship: 'child', ok: false }); await feed.refresh(); }
    catch (er) { setError((er as Error).message); }
  }
  async function remove(id: string) { setError(''); try { await api(`/api/v1/members/me/dependants/${id}`, { method: 'DELETE', token }); await feed.refresh(); } catch (e) { setError((e as Error).message); } }
  return (
    <details className="card">
      <summary><h2 style={{ display: 'inline' }}>People you look after</h2></summary>
      <p className="muted">Add family members who do not have their own phone. Cover and care for them are not switched on yet: this only keeps their details safely with your account.</p>
      <Err text={error || feed.error} />
      {feed.data?.items.map((d) => (
        <div key={d.id} className="row" style={{ justifyContent: 'space-between' }}>
          <span><strong>{d.fullName}</strong>, {d.relationship}, {d.ageYears} years{d.needsOwnConsent && <> <Pill>needs their own permission</Pill></>}</span>
          <button className="secondary" onClick={() => remove(d.id)}>Remove</button>
        </div>
      ))}
      {feed.data && feed.data.items.length < feed.data.limit && (
        <form onSubmit={add} aria-label="Add a dependant">
          <label htmlFor="dep-n">Full name</label><input id="dep-n" value={f.fullName} onChange={(e) => setF({ ...f, fullName: e.target.value })} required />
          <label htmlFor="dep-b">Date of birth</label><input id="dep-b" type="date" value={f.bornOn} onChange={(e) => setF({ ...f, bornOn: e.target.value })} required />
          <label htmlFor="dep-r">Relationship</label>
          <select id="dep-r" value={f.relationship} onChange={(e) => setF({ ...f, relationship: e.target.value })}>{['spouse', 'child', 'parent', 'sibling', 'other'].map((r) => <option key={r}>{r}</option>)}</select>
          <label className="inline"><input type="checkbox" checked={f.ok} onChange={(e) => setF({ ...f, ok: e.target.checked })} /> I am responsible for this person and agree for their details to be kept.</label>
          <button disabled={!f.ok}>Add person</button>
        </form>
      )}
    </details>
  );
}

// ------------------------------------------------------------------ member: groups and becoming an agent
interface Invite { id: string; groupName: string; status: string }

export function GroupsMemberCard({ token, onChanged }: { token: string; onChanged: () => void }) {
  const feed = useFeed<{ items: Invite[] }>(token, '/api/v1/members/me/group-invitations', 30000);
  const [name, setName] = useState('');
  const [error, setError] = useState(''); const [note, setNote] = useState('');
  const act = async (fn: () => Promise<unknown>, done = '') => { setError(''); setNote(''); try { await fn(); setNote(done); await feed.refresh(); } catch (e) { setError((e as Error).message); } };
  const create = (e: FormEvent) => { e.preventDefault(); void act(async () => { await api('/api/v1/groups', { method: 'POST', token, body: { name } }); setName(''); onChanged(); }, 'Group created. Use "Switch role" above to manage it as group administrator.'); };
  return (
    <details className="card">
      <summary><h2 style={{ display: 'inline' }}>Groups</h2></summary>
      <Err text={error || feed.error} />{note && <p role="status">{note}</p>}
      {feed.data?.items.length === 0 && <p className="muted">No group invitations.</p>}
      {feed.data?.items.map((i) => (
        <div key={i.id} className="row" style={{ justifyContent: 'space-between' }}>
          <span><strong>{i.groupName}</strong> <Pill>{i.status === 'active' ? 'you are in this group' : 'invitation'}</Pill>
            <br /><span className="muted">The group administrator can see whether your cover is active, never your health information.</span></span>
          {i.status === 'invited' && <span className="row">
            <button onClick={() => act(() => api(`/api/v1/members/me/group-invitations/${i.id}/accept`, { method: 'POST', token }), 'You joined the group.')}>Join</button>
            <button className="secondary" onClick={() => act(() => api(`/api/v1/members/me/group-invitations/${i.id}/decline`, { method: 'POST', token }))}>Decline</button></span>}
          {i.status === 'active' && <button className="secondary" onClick={() => act(() => api(`/api/v1/members/me/group-memberships/${i.id}/leave`, { method: 'POST', token }), 'You left the group.')}>Leave</button>}
        </div>
      ))}
      <form onSubmit={create} aria-label="New group"><label htmlFor="grp-n">Start a group (for example your market, union or workshop)</label>
        <input id="grp-n" value={name} onChange={(e) => setName(e.target.value)} minLength={2} maxLength={80} required /><button disabled={name.trim().length < 2}>Start group</button></form>
    </details>
  );
}

export function BecomeAgentCard({ token }: { token: string }) {
  const feed = useFeed<{ status: string; area?: string; note?: string | null }>(token, '/api/v1/enrolment/me/agent', 60000);
  const [area, setArea] = useState(''); const [error, setError] = useState('');
  async function apply(e: FormEvent) { e.preventDefault(); setError(''); try { await api('/api/v1/enrolment/agent-applications', { method: 'POST', token, body: { area } }); await feed.refresh(); } catch (er) { setError((er as Error).message); } }
  const s = feed.data?.status;
  return (
    <details className="card">
      <summary><h2 style={{ display: 'inline' }}>Enrolment agent</h2></summary>
      <Err text={error || feed.error} />
      {s === 'applied' && <p>Your application ({feed.data?.area}) is waiting for a supervisor.</p>}
      {s === 'active' && <p>You are approved as an enrolment agent. Use "Switch role" above.</p>}
      {s === 'suspended' && <p>Your agent access is paused{feed.data?.note ? `: ${feed.data.note}` : ''}.</p>}
      {(s === 'none' || s === 'rejected') && (
        <form onSubmit={apply} aria-label="Apply to be an agent">
          {s === 'rejected' && <p className="muted">Your last application was not accepted{feed.data?.note ? `: ${feed.data.note}` : ''}. You may apply again.</p>}
          <label htmlFor="ag-a">Where will you sign people up?</label><input id="ag-a" value={area} onChange={(e) => setArea(e.target.value)} minLength={2} required />
          <button disabled={area.trim().length < 2}>Apply</button>
        </form>
      )}
    </details>
  );
}

// ------------------------------------------------------------------ group administrator
interface Roster { id: string; label: string; phone: string; status: string; cover: string | null }

export function GroupAdminConsole({ token }: { token: string }) {
  const groups = useFeed<{ items: { id: string; name: string }[] }>(token, '/api/v1/groups', 60000);
  const [sel, setSel] = useState('');
  const gid = sel || groups.data?.items[0]?.id || '';
  return (
    <div className="staff two">
      <section className="card span"><h2>Your groups</h2><Err text={groups.error} />
        {groups.data?.items.length === 0 && <p className="muted">You do not run a group yet. Switch to member to start one.</p>}
        <div className="row">{groups.data?.items.map((g) => <button key={g.id} className={g.id === gid ? '' : 'secondary'} onClick={() => setSel(g.id)}>{g.name}</button>)}</div>
        <p className="muted">You see only whether each person's cover is active. Never names, health information or what care they used. Paying for members is not built yet.</p>
      </section>
      {gid && <GroupPanel key={gid} token={token} gid={gid} />}
    </div>
  );
}

function GroupPanel({ token, gid }: { token: string; gid: string }) {
  const roster = useFeed<{ items: Roster[] }>(token, `/api/v1/groups/${gid}/roster`, 15000);
  const [f, setF] = useState({ phone: '', label: '' });
  const [error, setError] = useState(''); const [note, setNote] = useState('');
  async function invite(e: FormEvent) {
    e.preventDefault(); setError(''); setNote('');
    try { await api(`/api/v1/groups/${gid}/invitations`, { method: 'POST', token, body: f }); setF({ phone: '', label: '' }); setNote('Invitation saved. The person sees it when they sign in with that phone number.'); await roster.refresh(); }
    catch (er) { setError((er as Error).message); }
  }
  async function remove(id: string) { setError(''); try { await api(`/api/v1/groups/members/${id}`, { method: 'DELETE', token }); await roster.refresh(); } catch (e) { setError((e as Error).message); } }
  const items = roster.data?.items;
  return (<>
    <section className="card"><h2>Invite someone</h2>
      <form onSubmit={invite} aria-label="Invite to group">
        <label htmlFor="gi-p">Phone number</label><input id="gi-p" inputMode="tel" value={f.phone} onChange={(e) => setF({ ...f, phone: e.target.value })} required />
        <label htmlFor="gi-l">A label only you will see (for example "Ada, cutter")</label><input id="gi-l" value={f.label} onChange={(e) => setF({ ...f, label: e.target.value })} maxLength={60} required />
        <button>Send invitation</button></form>
      {note && <p role="status">{note}</p>}
    </section>
    <section className="card"><h2>People {items && <Pill>{items.length}</Pill>}</h2><Err text={error || roster.error} />
      {items?.length === 0 && <p className="muted">Nobody yet.</p>}
      {items && items.length > 0 && <table><thead><tr><th>Label</th><th>Phone</th><th>Status</th><th>Cover</th><th /></tr></thead>
        <tbody>{items.map((r) => <tr key={r.id}><td>{r.label}</td><td>{r.phone}</td><td>{label(r.status)}</td><td>{r.cover ? label(r.cover) : ''}</td><td><button className="secondary" onClick={() => remove(r.id)}>Remove</button></td></tr>)}</tbody></table>}
    </section>
  </>);
}

// ------------------------------------------------------------------ enrolment agent
interface Wording { version: string; status: string; items: { purpose: string; title: string; text: string; required: boolean }[] }
interface BatchRow { id: string; capturedAt: string; name: string; phone: string; memberHasSignedIn: boolean }
interface DepForm { fullName: string; bornOn: string; relationship: string }
const blank = () => ({ phone: '', fullName: '', language: 'en', method: 'agent_signature', proofRef: '', purposes: ['care_delivery'] as string[], idType: 'nin_slip', idRef: '', deps: [] as DepForm[] });
const STATUS_TEXT: Record<string, string> = { accepted: 'Saved. The person can now sign in with this phone number.', duplicate_ignored: 'Already saved earlier (nothing changed).', conflict: 'This phone number already has an account. Nothing was changed.' };

const WORDING_CACHE = 'pontera.agent.wording.v1';   // the wording text is not personal data, so it may be kept for offline use
const readWording = (): Wording | null => { try { const t = localStorage.getItem(WORDING_CACHE); return t ? (JSON.parse(t) as Wording) : null; } catch { return null; } };
type SyncResult = { status: string; problems?: string[] };

export function AgentConsole({ token }: { token: string }) {
  const wordingFeed = useFeed<Wording>(token, '/api/v1/enrolment/wording', 600000);
  const [cached, setCached] = useState<Wording | null>(null);
  useEffect(() => { setCached(readWording()); }, []);
  useEffect(() => { if (wordingFeed.data) { try { localStorage.setItem(WORDING_CACHE, JSON.stringify(wordingFeed.data)); } catch { /* storage blocked */ } } }, [wordingFeed.data]);
  const wording = { data: wordingFeed.data ?? cached, error: wordingFeed.data ? '' : wordingFeed.error };
  const batch = useFeed<{ items: BatchRow[] }>(token, '/api/v1/enrolment/batch', 20000);
  const [f, setF] = useState(blank());
  const [error, setError] = useState(''); const [note, setNote] = useState('');
  // Offline queue (encrypted with the agent's PIN; see offline-queue.ts and finding F-94).
  const [sess, setSess] = useState<Unlocked | null>(null);
  const [queue, setQueue] = useState<QueuedItem[]>([]);
  const [pin, setPin] = useState(''); const [syncing, setSyncing] = useState(false);
  const busy = useRef(false);
  const toggle = (p: string) => setF((s) => ({ ...s, purposes: s.purposes.includes(p) ? s.purposes.filter((x) => x !== p) : [...s.purposes, p] }));
  const setDep = (i: number, d: Partial<DepForm>) => setF((s) => ({ ...s, deps: s.deps.map((x, j) => (j === i ? { ...x, ...d } : x)) }));

  async function unlockWithPin(e: FormEvent) {
    e.preventDefault(); setError('');
    try { const r = await unlockQueue(pin); setSess(r.session); setQueue(r.items); setPin(''); }
    catch (er) { setError((er as Error).message === 'wrong_pin' ? 'That PIN does not open the saved sign-ups.' : 'Could not unlock.'); }
  }
  async function persist(next: QueuedItem[], s = sess) { setQueue(next); if (s) await saveQueue(s, next); }

  const sync = useCallback(async () => {
    const todo = queue.filter((q) => !q.problem); const stuck = queue.filter((q) => q.problem);   // items with a problem wait for the agent, they are not re-sent
    if (!sess || busy.current || todo.length === 0) return;
    busy.current = true; setSyncing(true);
    try {
      const keep: QueuedItem[] = [...stuck]; let sent = 0;
      for (let i = 0; i < todo.length; i += 50) {
        const chunk = todo.slice(i, i + 50);
        let results: SyncResult[];
        try { results = (await api<{ results: SyncResult[] }>('/api/v1/enrolment/batch', { method: 'POST', token, body: { items: chunk.map((q) => q.item) } })).results; }
        catch (er) { if (er instanceof ApiError && er.status === 0) { keep.push(...todo.slice(i)); break; } throw er; }
        chunk.forEach((q, k) => { const r = results[k]; if (r.status === 'accepted' || r.status === 'duplicate_ignored') sent++; else keep.push({ ...q, problem: r.status === 'conflict' ? 'This phone number already has an account.' : `Not saved: ${r.problems?.join(', ') ?? r.status}` }); });
      }
      await persist(keep); if (sent) { setNote(`${sent} saved sign-up${sent === 1 ? '' : 's'} sent.`); await batch.refresh(); }
    } catch (er) { setError((er as Error).message); }
    finally { busy.current = false; setSyncing(false); }
  }, [sess, queue, token]);   // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => { window.addEventListener('online', sync); const t = setInterval(sync, 30000); return () => { window.removeEventListener('online', sync); clearInterval(t); }; }, [sync]);

  async function submit(e: FormEvent) {
    e.preventDefault(); setError(''); setNote('');
    const item = {
      clientRef: `web-${crypto.randomUUID()}`, phone: f.phone, fullName: f.fullName, language: f.language,
      consent: { method: f.method, proofRef: f.proofRef, wordingVersion: wording.data!.version, purposes: f.purposes },
      identity: f.idType === 'none' ? { type: 'none' } : { type: f.idType, reference: f.idRef },
      dependants: f.deps,
    };
    const keepForLater = async () => {
      if (!sess) { setError('No connection. Type your PIN under "Work without internet" first, then save again.'); return; }
      await persist([...queue, { clientRef: item.clientRef, savedAt: new Date().toISOString(), item }]);
      setNote('No connection: saved on this phone, protected by your PIN. It will be sent when you are back online.'); setF(blank());
    };
    if (!navigator.onLine) return keepForLater();
    try {
      const r = await api<{ results: SyncResult[] }>('/api/v1/enrolment/batch', { method: 'POST', token, body: { items: [item] } });
      const res = r.results[0];
      if (res.status === 'rejected') setError(`Not saved. Please check: ${res.problems?.join(', ')}`);
      else { setNote(STATUS_TEXT[res.status] ?? res.status); if (res.status === 'accepted') setF(blank()); await batch.refresh(); }
    } catch (er) { if (er instanceof ApiError && er.status === 0) return keepForLater(); setError((er as Error).message); }
  }
  return (
    <div className="staff two">
      <section className="card"><h2>Sign someone up</h2>
        <p className="muted">Read the permissions below to the person, or let them read them, before they sign or agree by voice. Without internet, sign-ups are kept on this phone, locked with your PIN, and sent when you are back online.</p>
        {!sess && (
          <form onSubmit={unlockWithPin} aria-label="Work without internet" className="row">
            <label htmlFor="ag-pin" style={{ margin: 0 }}>Work without internet{hasQueue() ? ' (saved sign-ups are waiting)' : ''}: your PIN</label>
            <input id="ag-pin" type="password" inputMode="numeric" autoComplete="off" value={pin} onChange={(e) => setPin(e.target.value)} style={{ width: 'auto' }} />
            <button className="secondary" disabled={pin.length < 4}>Unlock</button>
          </form>)}
        {sess && <p className="muted" role="status">Offline protection is on. {queue.length} waiting to be sent {queue.length > 0 && <button type="button" className="secondary" onClick={sync} disabled={syncing}>{syncing ? 'Sending…' : 'Send now'}</button>}</p>}
        {queue.map((q) => <p key={q.clientRef} className={q.problem ? 'error' : 'muted'}>Saved {when(q.savedAt)}{q.problem ? ` · ${q.problem}` : ''} {q.problem && <button type="button" className="secondary" onClick={() => persist(queue.filter((x) => x.clientRef !== q.clientRef))}>Discard</button>}</p>)}
        <form onSubmit={submit} aria-label="Sign someone up">
          <label htmlFor="ag-ph">Their phone number</label><input id="ag-ph" inputMode="tel" value={f.phone} onChange={(e) => setF({ ...f, phone: e.target.value })} required />
          <label htmlFor="ag-nm">Full name</label><input id="ag-nm" value={f.fullName} onChange={(e) => setF({ ...f, fullName: e.target.value })} required />
          <label htmlFor="ag-lg">Language used</label>
          <select id="ag-lg" value={f.language} onChange={(e) => setF({ ...f, language: e.target.value })}>{[['en', 'English'], ['pcm', 'Pidgin'], ['yo', 'Yoruba'], ['ha', 'Hausa'], ['ig', 'Igbo']].map(([k, v]) => <option key={k} value={k}>{v}</option>)}</select>
          <fieldset><legend>Permissions the person agreed to {wording.data && <Pill>wording: {wording.data.status}</Pill>}</legend>
            {wording.data?.items.map((i) => (
              <label key={i.purpose} className="inline" style={{ alignItems: 'flex-start' }}>
                <input type="checkbox" checked={f.purposes.includes(i.purpose)} disabled={i.required} onChange={() => toggle(i.purpose)} /><span>{i.text}{i.required && <em> (needed to sign up)</em>}</span></label>))}
          </fieldset>
          <label htmlFor="ag-me">How did they agree?</label>
          <select id="ag-me" value={f.method} onChange={(e) => setF({ ...f, method: e.target.value })}><option value="agent_signature">Signed on paper or screen</option><option value="agent_voice">Agreed by voice</option></select>
          <label htmlFor="ag-pr">Proof reference (the form number or recording name)</label><input id="ag-pr" value={f.proofRef} onChange={(e) => setF({ ...f, proofRef: e.target.value })} required />
          <label htmlFor="ag-it">Identity shown</label>
          <select id="ag-it" value={f.idType} onChange={(e) => setF({ ...f, idType: e.target.value })}>
            {[['nin_slip', 'NIN slip'], ['voters_card', "Voter's card"], ['drivers_licence', "Driver's licence"], ['intl_passport', 'International passport'], ['community_attestation', 'Vouched for by a community leader'], ['none', 'Nothing shown']].map(([k, v]) => <option key={k} value={k}>{v}</option>)}</select>
          {f.idType !== 'none' && <><label htmlFor="ag-ir">{f.idType === 'community_attestation' ? 'Name of the person vouching' : 'Number on the document'}</label><input id="ag-ir" value={f.idRef} onChange={(e) => setF({ ...f, idRef: e.target.value })} required /></>}
          <h3>People they look after</h3>
          {f.deps.map((d, i) => (
            <div key={i} className="row">
              <input aria-label={`Dependant ${i + 1} name`} placeholder="Full name" value={d.fullName} onChange={(e) => setDep(i, { fullName: e.target.value })} required />
              <input aria-label={`Dependant ${i + 1} date of birth`} type="date" value={d.bornOn} onChange={(e) => setDep(i, { bornOn: e.target.value })} required />
              <select aria-label={`Dependant ${i + 1} relationship`} value={d.relationship} onChange={(e) => setDep(i, { relationship: e.target.value })}>{['spouse', 'child', 'parent', 'sibling', 'other'].map((r) => <option key={r}>{r}</option>)}</select>
              <button type="button" className="secondary" onClick={() => setF((s) => ({ ...s, deps: s.deps.filter((_, j) => j !== i) }))}>Remove</button>
            </div>))}
          {f.deps.length < 5 && <button type="button" className="secondary" onClick={() => setF((s) => ({ ...s, deps: [...s.deps, { fullName: '', bornOn: '', relationship: 'child' }] }))}>Add a dependant</button>}
          <button disabled={!wording.data}>Save</button>
        </form>
        {note && <p role="status">{note}</p>}<Err text={error || wording.error} />
      </section>
      <section className="card"><h2>Your sign-ups {batch.data && <Pill>{batch.data.items.length}</Pill>}</h2><Err text={batch.error} />
        {batch.data?.items.length === 0 && <p className="muted">None yet.</p>}
        {batch.data && batch.data.items.length > 0 && <table><thead><tr><th>When</th><th>Person</th><th>Phone</th><th>Signed in</th></tr></thead>
          <tbody>{batch.data.items.map((b) => <tr key={b.id}><td>{when(b.capturedAt)}</td><td>{b.name}</td><td>{b.phone}</td><td>{b.memberHasSignedIn ? 'yes' : 'not yet'}</td></tr>)}</tbody></table>}
        <p className="muted">Taking cash and the end-of-day float count are not built: the rules for agent cash are still undecided.</p>
      </section>
    </div>
  );
}

// ------------------------------------------------------------------ agent supervisor
interface App { userId: string; status: string; area: string; appliedAt: string; phone: string }

export function SupervisorConsole({ token }: { token: string }) {
  const pending = useFeed<{ items: App[] }>(token, '/api/v1/enrolment/agent-applications?status=applied', 15000);
  const active = useFeed<{ items: App[] }>(token, '/api/v1/enrolment/agent-applications?status=active', 30000);
  const [notes, setNotes] = useState<Record<string, string>>({});
  const [error, setError] = useState('');
  const decide = useCallback(async (id: string, decision: string) => {
    setError('');
    try { await api(`/api/v1/enrolment/agent-applications/${id}/decision`, { method: 'POST', token, body: { decision, note: notes[id] || (decision === 'approve' ? 'Approved' : '') } }); await Promise.all([pending.refresh(), active.refresh()]); }
    catch (e) { setError((e as Error).message); }
  }, [token, notes, pending, active]);
  const table = (rows: App[] | undefined, acts: [string, string][]) => rows && rows.length > 0 ? (
    <table><thead><tr><th>Phone</th><th>Area</th><th>Since</th><th>Note</th><th /></tr></thead>
      <tbody>{rows.map((a) => <tr key={a.userId}><td>{a.phone}</td><td>{a.area}</td><td>{when(a.appliedAt)}</td>
        <td><input aria-label={`Note for ${a.phone}`} value={notes[a.userId] ?? ''} onChange={(e) => setNotes({ ...notes, [a.userId]: e.target.value })} placeholder="Reason (needed to reject or pause)" /></td>
        <td>{acts.map(([d, text]) => <button key={d} className={d === 'approve' ? '' : 'secondary'} onClick={() => decide(a.userId, d)}>{text}</button>)}</td></tr>)}</tbody></table>) : <p className="muted">None.</p>;
  return (
    <div className="staff">
      <section className="card"><h2>Agent applications {pending.data && <Pill>{pending.data.items.length}</Pill>}</h2><Err text={error || pending.error} />
        {table(pending.data?.items, [['approve', 'Approve'], ['reject', 'Reject']])}
        <p className="muted">You see only a masked phone number and the area. Approval gives the person the enrolment agent role; they must still sign in with a PIN on a registered device (not built in the web app).</p></section>
      <section className="card"><h2>Active agents {active.data && <Pill>{active.data.items.length}</Pill>}</h2><Err text={active.error} />
        {table(active.data?.items, [['suspend', 'Pause access']])}</section>
    </div>
  );
}
