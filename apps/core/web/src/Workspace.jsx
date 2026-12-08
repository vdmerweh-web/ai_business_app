import React, {useEffect, useRef, useState} from 'react';
import {ChevronDown, Plus, Check, Building2, Globe} from 'lucide-react';
import {api, post} from './lib.js';
import Hint from './Hint.jsx';

// Workspace switcher. Admin mode only inside this app's own business (Codegreene or Planet Grid); every site is client mode.
export default function Workspace({me}) {
  const [open, setOpen] = useState(false);
  const [data, setData] = useState(null);
  const [adding, setAdding] = useState(false);
  const [form, setForm] = useState({name: '', slug: '', org: ''});
  const [msg, setMsg] = useState(null);
  const [busy, setBusy] = useState(false);
  const box = useRef(null);
  useEffect(() => { if (open && !data) api('/workspaces').then(setData).catch(e => setMsg(e.message)); }, [open]);
  useEffect(() => {
    if (!open) return;
    const k = e => { if (e.key === 'Escape') setOpen(false); };
    addEventListener('keydown', k); return () => removeEventListener('keydown', k);
  }, [open]);
  const ws = me.workspace;
  if (!ws) return null;
  const sw = async id => { setBusy(true); try { await post('/workspaces/switch', {clientId: id}); location.href = '/'; } catch (e) { setMsg(e.message); setBusy(false); } };
  const add = async e => {
    e.preventDefault(); setBusy(true); setMsg(null);
    try { const r = await post('/workspaces/add-site', {...form, org: form.org || ws.org}); location.href = '/web/' + r.siteId; }
    catch (er) { setMsg(er.message); setBusy(false); }
  };
  const slugify = v => v.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 40);
  return (
    <div ref={box} className="w-full">
      <button type="button" aria-expanded={open} aria-controls="ws-panel" onClick={() => setOpen(o => !o)}
        className="w-full flex items-center gap-2 rounded-lg px-3 min-h-11 bg-white/10 hover:bg-white/15 text-left text-sm transition-colors">
        <span className="flex-1 min-w-0">
          <span className="block truncate font-medium">{ws.name}</span>
          <span className="block text-[11px] uppercase tracking-wide text-white/70">{ws.mode === 'admin' ? 'Admin mode' : 'Client mode'}{ws.kind === 'demo' ? ' · demo' : ''}</span>
        </span>
        <ChevronDown size={16} aria-hidden className={`transition-transform ${open ? 'rotate-180' : ''}`}/>
        <span className="sr-only">Switch workspace</span>
      </button>
      {open && (
        <div id="ws-panel" role="region" aria-label="Workspaces" className="rise mt-2 rounded-xl bg-white text-slate-900 p-3 shadow-lg ring-1 ring-black/10 text-sm">
          <p className="text-xs text-slate-600">Admin mode<Hint term="Admin mode" meaning="You can see and manage every client and the platform settings."/> is only inside {me.brand?.name || 'this business'}. Inside a site you see what the client sees (client mode).</p>
          {!data && !msg && <p role="status" className="mt-2">Loading…</p>}
          {data && (
            <ul className="mt-2 flex flex-col gap-1 max-h-72 overflow-auto">
              {data.list.map(w => (
                <li key={w.id}>
                  <button type="button" disabled={busy || w.current} onClick={() => sw(w.id)} aria-current={w.current ? 'true' : undefined}
                    className={`w-full flex items-center gap-2 rounded-lg px-2 min-h-11 text-left ${w.current ? 'bg-brand-50' : 'hover:bg-slate-50'}`}>
                    {w.kind === 'org' ? <Building2 size={16} aria-hidden/> : <Globe size={16} aria-hidden/>}
                    <span className="flex-1 min-w-0"><span className="block truncate">{w.name}</span>
                      <span className="block text-[11px] text-slate-600">{w.mode === 'admin' ? 'Admin mode' : 'Client mode'}{w.kind !== 'org' ? ` · ${w.orgName}` : ''}{w.kind === 'demo' ? ' · demo' : ''}</span></span>
                    {w.current && <Check size={16} aria-hidden/>}{w.current && <span className="sr-only">(you are here)</span>}
                  </button>
                </li>
              ))}
            </ul>
          )}
          {!adding ? (
            <button type="button" onClick={() => setAdding(true)} className="mt-2 w-full flex items-center gap-2 rounded-lg px-2 min-h-11 ring-1 ring-slate-300 hover:bg-slate-50"><Plus size={16} aria-hidden/>Add a site</button>
          ) : (
            <form onSubmit={add} className="mt-2 grid gap-2">
              <label className="grid gap-1"><span className="font-medium">Site name</span>
                <input required minLength={2} maxLength={80} value={form.name} onChange={e => setForm({...form, name: e.target.value, slug: form.slugTouched ? form.slug : slugify(e.target.value)})} className="min-h-11 rounded-lg border border-slate-300 px-2"/></label>
              <label className="grid gap-1"><span className="font-medium">Address name</span>
                <input required pattern="[a-z0-9][a-z0-9-]{1,38}[a-z0-9]" value={form.slug} onChange={e => setForm({...form, slug: e.target.value, slugTouched: true})} aria-describedby="ws-slug-h" className="min-h-11 rounded-lg border border-slate-300 px-2 font-mono"/>
                <span id="ws-slug-h" className="text-xs text-slate-600">Small letters, numbers and dashes, like sunny-bakery.</span></label>
              {data?.isStaff && Object.keys(data.orgs || {}).length > 1 && <label className="grid gap-1"><span className="font-medium">Belongs to</span>
                <select value={form.org || ws.org} onChange={e => setForm({...form, org: e.target.value})} className="min-h-11 rounded-lg border border-slate-300 px-2">
                  {Object.entries(data.orgs).map(([k, v]) => <option key={k} value={k}>{v}</option>)}
                </select></label>}
              <p className="text-xs text-slate-600">{data?.isStaff ? 'This makes a new client space for the site and takes you into it in client mode.' : 'This adds the site to your account (your plan sets how many sites you can have).'}</p>
              <div className="flex gap-2">
                <button type="submit" disabled={busy} className="rounded-lg bg-brand-700 text-white px-3 min-h-11 hover:bg-brand-900 disabled:opacity-60">{busy ? 'Making it…' : 'Add site'}</button>
                <button type="button" onClick={() => setAdding(false)} className="rounded-lg px-3 min-h-11 ring-1 ring-slate-300">Cancel</button>
              </div>
            </form>
          )}
          {msg && <p role="alert" className="mt-2 rounded-lg bg-red-50 text-red-900 px-2 py-2">{msg}</p>}
        </div>
      )}
    </div>
  );
}
