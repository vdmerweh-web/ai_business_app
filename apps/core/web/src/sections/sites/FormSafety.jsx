import React, {useEffect, useState} from 'react';
import {ShieldCheck, Save} from 'lucide-react';
import {api, when} from '../../lib.js';
import Hint from '../../Hint.jsx';
import {Card, Btn, Field, Msg, Badge, useAction, put} from '../../ui.jsx';

const LAYER = {https: 'Not a safe (https) link', size: 'Too much text', honeypot: 'Filled in the hidden box (a bot)', origin: 'Sent from another website', token: 'No good form ticket', links: 'Had a web link', ai: 'The AI said spam'};
const csv = v => (v || []).join(', ');
const split = s => String(s || '').split(',').map(x => x.trim()).filter(Boolean);

function Check({label, hint, checked, onChange}) {
  const id = React.useId();
  return (
    <div className="flex items-start gap-3 rounded-xl ring-1 ring-slate-200 p-3">
      <input id={id} type="checkbox" className="mt-1 h-5 w-5" checked={!!checked} onChange={e => onChange(e.target.checked)} aria-describedby={id + '-h'}/>
      <div><label htmlFor={id} className="font-medium">{label}</label><p id={id + '-h'} className="text-sm text-slate-600">{hint}</p></div>
    </div>
  );
}

// Per-site form settings: spam layers, emails (off by default) and locked answers. Saved to the test and the live copy.
export default function FormSafety({site}) {
  const [d, setD] = useState(null);
  const [s, setS] = useState(null);
  const a = useAction();
  const load = () => api(`/sites/${site.id}/form-settings?copy=live`).then(r => { setD(r); setS({...r.settings, allowed_origins: csv(r.settings.allowed_origins), link_ok_fields: csv(r.settings.link_ok_fields), encrypt_fields: csv(r.settings.encrypt_fields)}); }).catch(e => setD({error: e.message}));
  useEffect(() => { load(); }, [site.id]);
  if (!d) return null;
  if (d.error) return <Card><p className="text-sm">{d.error}</p></Card>;
  const set = (k, v) => setS({...s, [k]: v});
  const save = () => a.run(async () => {
    const body = {...s, allowed_origins: split(s.allowed_origins), link_ok_fields: split(s.link_ok_fields), encrypt_fields: split(s.encrypt_fields)};
    await put(`/sites/${site.id}/form-settings`, {...body, copy: 'test'});
    await put(`/sites/${site.id}/form-settings`, {...body, copy: 'live'});
    await load();
  }, 'Saved on test and live.');
  const ai = <>AI<Hint term="AI" meaning="Artificial Intelligence: a computer program that can read and answer like a person."/></>;
  return (
    <Card>
      <h2 className="text-xl font-semibold flex items-center gap-2"><ShieldCheck size={20} aria-hidden/> Form safety and emails</h2>
      <p className="text-sm text-slate-600">Every form on this site sends its answers to one safe address (only https<Hint term="HTTPS" meaning="Hypertext Transfer Protocol Secure: the safe kind of web link. Data is locked on the way."/>). Real messages go to your CRM<Hint term="CRM" meaning="Customer Relationship Management: your list of people who contacted you, with their messages."/>. Spam is stopped and kept in a spam list below.</p>
      <p className="mt-2 text-sm">{ai} spam check: {d.aiReady ? <Badge tone="green">Ready</Badge> : <Badge tone="amber">Needs a Grok key. Posts are saved as “unchecked”.</Badge>}</p>

      <h3 className="mt-4 font-semibold">Stop spam</h3>
      <div className="mt-2 grid gap-2 sm:grid-cols-2">
        <Check label={<>{ai} spam check</>} hint="An AI reads each message. Spam is never saved as a lead. If it is not sure, a person checks it." checked={s.ai_check} onChange={v => set('ai_check', v)}/>
        <Check label="No web links" hint="Messages may not hold links like www or http. Most spam has links." checked={s.block_links} onChange={v => set('block_links', v)}/>
        <Check label="Need a form ticket" hint="The page gets a short-lived ticket from us. Posts without one are turned away." checked={s.require_token} onChange={v => set('require_token', v)}/>
        <Check label="Only from this website" hint="Posts must come from this site’s own web address." checked={s.origin_check} onChange={v => set('origin_check', v)}/>
      </div>
      <div className="mt-2 grid gap-3 sm:grid-cols-2">
        <Field label="Boxes that may hold a link" hint="Field names, with commas. Example: website. Leave empty for none."><input value={s.link_ok_fields} onChange={e => set('link_ok_fields', e.target.value)}/></Field>
        <Field label="Other web addresses allowed to send" hint={`Start with https://, with commas. Already allowed: ${(d.origins || []).join(', ')}`}><input value={s.allowed_origins} onChange={e => set('allowed_origins', e.target.value)}/></Field>
      </div>

      <h3 className="mt-4 font-semibold">Emails (off until you turn them on)</h3>
      <p className="text-sm text-slate-600">Who gets an email, and what it says, only come from here. A form can never change them. For now emails are only stored in the outbox, not sent.</p>
      <div className="mt-2 grid gap-2 sm:grid-cols-2">
        <Check label="Send me a note for each new message" hint="Goes to the email address below." checked={s.notify_on} onChange={v => set('notify_on', v)}/>
        <Check label="Send the visitor a thank-you reply" hint="Only for messages that passed the spam check." checked={s.reply_on} onChange={v => set('reply_on', v)}/>
      </div>
      <div className="mt-2 grid gap-3 sm:grid-cols-2">
        <Field label="Email for notes"><input type="email" value={s.notify_to || ''} onChange={e => set('notify_to', e.target.value)}/></Field>
        <Field label="Reply subject"><input value={s.reply_subject || ''} onChange={e => set('reply_subject', e.target.value)}/></Field>
        <div className="sm:col-span-2"><Field label="Reply words"><textarea rows={3} value={s.reply_text || ''} onChange={e => set('reply_text', e.target.value)}/></Field></div>
      </div>

      <h3 className="mt-4 font-semibold">Lock private answers</h3>
      <div className="mt-2"><Field label="Answers to lock (encrypt) in the database" hint="Field names, with commas. Example: id_number, health. Only people signed in to this CRM can read them."><input value={s.encrypt_fields} onChange={e => set('encrypt_fields', e.target.value)}/></Field></div>

      <div className="mt-3"><Btn busy={a.busy} onClick={save}><Save size={16} aria-hidden/>Save</Btn></div>
      <Msg msg={a.msg}/>

      <h3 className="mt-5 font-semibold">Spam stopped (live site)</h3>
      {d.counts?.length ? <p className="text-sm text-slate-600">Last 30 days: {d.counts.map(c => `${LAYER[c.layer] || c.layer}: ${c.n}`).join(' · ')}</p> : null}
      {d.spam?.length ? <div className="mt-2 overflow-x-auto"><table className="w-full text-sm">
        <caption className="sr-only">Recent posts that were stopped</caption>
        <thead><tr className="text-left text-slate-600"><th scope="col" className="py-1 pr-3">When</th><th scope="col" className="pr-3">Form</th><th scope="col" className="pr-3">Why</th><th scope="col">Note</th></tr></thead>
        <tbody className="divide-y divide-slate-100">{d.spam.map(x => <tr key={x.id}><td className="py-1 pr-3 whitespace-nowrap">{when(x.created_at)}</td><td className="pr-3">{x.form_id || x.module}</td><td className="pr-3">{LAYER[x.layer] || x.layer}</td><td className="break-words">{x.reason}</td></tr>)}</tbody>
      </table></div> : <p className="mt-1 text-sm text-slate-600">Nothing stopped yet.</p>}
    </Card>
  );
}
