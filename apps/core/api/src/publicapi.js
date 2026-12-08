// Public endpoints used by the module tags on client sites (<pg-contact-form>, <pg-funnel>, <pg-booking>).
// No cookies, no sign-in. CORS is open because sites live on other addresses.
// Forms and funnels run the Studio spam layers first (formguard.js), then the AI check (spamcheck.js).
import rateLimit from 'express-rate-limit';
import {slugInBrand} from './brand.js';
import {db} from './db.js';
import {copyRow} from './sites.js';
import {copyPool, migrateCopy} from './pgsites.js';
import {moduleOn, moduleById} from './modules.js';
import {tzParts, zonedToUtc} from './timeutil.js';
import {stubMail} from './mailstub.js';
import {LIMITS, STANDARD_FIELDS, stripTags, cleanValue, cleanCustom, issueToken, checkToken, useToken, originOk, clientIp, firewallLog, spamLog, formSettings, encryptFields, describe} from './formguard.js';
import {aiSpamCheck} from './spamcheck.js';

const err = (m, s = 400) => Object.assign(new Error(m), {status: s});
const DAYS = ['sun', 'mon', 'tue', 'wed', 'thu', 'fri', 'sat'];
const clip = (v, n = 500) => String(v ?? '').trim().slice(0, n);
const isEmail = v => /^[^\s@]{1,64}@[^\s@]{1,190}\.[a-z]{2,}$/i.test(v);

async function ctx(req, moduleId) {
  const slug = String(req.params.slug || '').toLowerCase();
  const copy = req.params.copy === 'test' ? 'test' : req.params.copy === 'live' ? 'live' : null;
  if (!copy) throw err('Bad copy', 404);
  const site = db.prepare('select * from sites where slug=?').get(slug);
  if (!site || !slugInBrand(slug)) throw err('No such site', 404);
  if (!moduleOn(site.client_id, moduleId)) throw err(`${moduleById(moduleId)?.name || moduleId} is off for this site`, 403);
  const row = copyRow(site.id, copy);
  await migrateCopy(row);
  return {site, copy, pool: copyPool(row)};
}

async function upsertContact(pool, {name, email, phone, source, tag, custom}) {
  let c = email ? (await pool.query('select * from contacts where lower(email)=lower($1) order by id limit 1', [email])).rows[0] : null;
  if (c) {
    await pool.query(`update contacts set name=coalesce(nullif($2,''),name), phone=coalesce(nullif($3,''),phone), tags=(select array(select distinct unnest(tags || $4::text[]))), custom=custom || $5::jsonb where id=$1`, [c.id, name || '', phone || '', [tag], JSON.stringify(custom || {})]);
    return c.id;
  }
  c = (await pool.query('insert into contacts(name,email,phone,source,tags,custom) values($1,$2,$3,$4,$5,$6) returning id', [name || null, email || null, phone || null, source, [tag], JSON.stringify(custom || {})])).rows[0];
  return c.id;
}

export function publicRoutes(r, {W}) {
  const cors = (req, res, next) => {
    res.set({'Access-Control-Allow-Origin': '*', 'Access-Control-Allow-Methods': 'GET, POST, OPTIONS', 'Access-Control-Allow-Headers': 'Content-Type', 'Access-Control-Max-Age': '600', 'Cross-Origin-Resource-Policy': 'cross-origin'});
    if (req.method === 'OPTIONS') return res.status(204).end();
    next();
  };
  const postLimit = rateLimit({windowMs: 10 * 60e3, limit: 20, standardHeaders: 'draft-7', legacyHeaders: false, message: {error: 'Too many tries. Please wait a few minutes.'}});
  r.use('/public', cors, rateLimit({windowMs: 60e3, limit: 120, standardHeaders: 'draft-7', legacyHeaders: false}));
  r.get('/public/ping', (req, res) => res.json({ok: true}));
  const P = '/public/:slug/:copy';
  // Self-describing forms API: what a form must send. Bobby Bot builds forms against this.
  r.get(P + '/forms-api', W(async (req, res) => {
    const {site, copy} = await ctx(req, 'contact-form');
    res.json(describe(site.slug, copy));
  }));
  // A short-lived form ticket (token). Forms get one when the page loads and send it back as "token".
  r.get(P + '/form-token', W(async (req, res) => {
    const {site, copy} = await ctx(req, 'contact-form');
    res.set('Cache-Control', 'no-store').json({token: issueToken(site.slug, copy)});
  }));
  r.get(P + '/form/:id', W(async (req, res) => {
    const {site, copy, pool} = await ctx(req, 'contact-form');
    const f = (await pool.query('select id,title,fields,success_text from forms where id=$1', [clip(req.params.id, 40)])).rows[0];
    if (!f) throw err('No such form', 404);
    const defs = (await pool.query('select key,label,type,options from field_defs order by id')).rows;
    res.set('Cache-Control', 'no-store').json({...f, customFields: defs, token: issueToken(site.slug, copy)});
  }));

  // The spam layers that run before anything is saved. Returns {settings, linksOk} or sends the answer itself.
  async function guard(req, res, {site, copy, pool, module, formId}) {
    const b = req.body || {};
    const ip = clientIp(req);
    const settings = await formSettings(pool);
    const stop = async (layer, reason, status, message, data) => {
      await spamLog(pool, {module, formId, layer, reason, ip, data});
      firewallLog(ip, site.slug, layer);
      if (status === 200) res.json({ok: true, message: 'Thank you!'}); // never tell a bot it was caught
      else res.status(status).json({error: message});
      return null;
    };
    if (req.protocol !== 'https' && !/^(127\.|::1|localhost)/.test(req.hostname || '')) return stop('https', 'not https', 400, 'Please use the https:// address of this site.');
    let size = 0; try { size = Buffer.byteLength(JSON.stringify(b)); } catch { size = Infinity; }
    if (size > LIMITS.bodyBytes) return stop('size', `package ${size} bytes`, 413, 'That is too much text for this form. Please make it shorter.');
    if (b.website) return stop('honeypot', 'hidden box was filled in', 200, null, {website: stripTags(String(b.website)).slice(0, 200)});
    if (settings.origin_check && !originOk(req, site, settings)) return stop('origin', `origin ${String(req.get('origin') || 'none').slice(0, 100)}`, 403, 'This form can only be sent from its own website.');
    if (settings.require_token) {
      const why = checkToken(b.token, site.slug, copy);
      if (why) {
        if (why === 'expired' || why === 'missing') { await spamLog(pool, {module, formId, layer: 'token', reason: why, ip}); return void res.status(400).json({error: why === 'expired' ? 'This page was open too long. Please reload it and send again.' : 'Please reload the page and send the form again.'}); }
        return stop('token', why, 400, 'Please reload the page and send the form again.');
      }
    }
    return {settings, ip, linksOk: new Set(settings.block_links ? (settings.link_ok_fields || []) : ['*'])};
  }
  // Clean every value; throws a kind message when a link is found (and logs it).
  async function cleanOrStop(res, g, ctxv, fn) {
    try { return fn(g.linksOk.has('*') ? {has: () => true} : g.linksOk); }
    catch (e) {
      if (!e.link) throw e;
      await spamLog(ctxv.pool, {module: ctxv.module, formId: ctxv.formId, layer: 'links', reason: `link in "${e.link}"`, ip: g.ip});
      firewallLog(g.ip, ctxv.site.slug, 'links');
      res.status(400).json({error: e.message});
      return null;
    }
  }
  async function aiAndSave(res, g, {site, copy, pool, module, formId, data, contact, successText, title}) {
    let check = {verdict: 'unchecked', reason: 'The AI check is switched off for this site.'};
    if (g.settings.ai_check) check = await aiSpamCheck({site, formId, data});
    if (check.verdict === 'spam') {
      await spamLog(pool, {module, formId, layer: 'ai', reason: check.reason, ip: g.ip, data});
      firewallLog(g.ip, site.slug, 'ai');
      return res.json({ok: true, message: successText || 'Thank you!'});
    }
    const stored = encryptFields(data, g.settings.encrypt_fields);
    const custom = encryptFields(contact.custom || {}, g.settings.encrypt_fields);
    const contactId = await upsertContact(pool, {...contact, custom});
    await pool.query('insert into submissions(contact_id,module,form_id,data,status,check_note) values($1,$2,$3,$4,$5,$6)', [contactId, module, formId, JSON.stringify(stored), check.verdict === 'ok' ? 'ok' : check.verdict, check.reason || null]);
    // Mail goes out only when the site settings say so, to the address in the settings (never from the form).
    // All mail is still stubbed: it is only stored in the outbox, nothing is sent.
    const s = g.settings;
    if (s.notify_on && isEmail(s.notify_to || '')) stubMail({clientId: site.client_id, siteId: site.id, copy, to: s.notify_to, subject: `New message on ${site.name}`, body: `${contact.name || 'Someone'} sent the "${title}" form.${check.verdict !== 'ok' ? ` (Spam check: ${check.verdict})` : ''}`});
    if (s.reply_on && check.verdict === 'ok' && isEmail(contact.email || '') && s.reply_text) stubMail({clientId: site.client_id, siteId: site.id, copy, to: contact.email, subject: s.reply_subject || `Thank you from ${site.name}`, body: s.reply_text});
    res.json({ok: true, message: successText || 'Thank you!'});
  }

  r.post(P + '/form/:id', postLimit, W(async (req, res) => {
    const {site, copy, pool} = await ctx(req, 'contact-form');
    const formId = clip(req.params.id, 40).toLowerCase();
    if (!/^[a-z0-9-]{1,40}$/.test(formId)) throw err('Bad form name');
    const base = {site, copy, pool, module: 'contact-form', formId};
    const g = await guard(req, res, base);
    if (!g) return;
    const b = req.body || {};
    const f = (await pool.query('select * from forms where id=$1', [formId])).rows[0];
    const defs = (await pool.query('select key from field_defs')).rows.map(x => x.key);
    const out = await cleanOrStop(res, g, base, linksOk => {
      const data = {};
      if (f) {
        // A form the site knows: check its questions like before.
        for (const fld of f.fields) {
          const v = cleanValue(b[fld.key] ?? '', {key: fld.type === 'email' ? 'email' : fld.key, max: fld.type === 'textarea' ? LIMITS.longText : LIMITS.shortText, linksOk});
          if (fld.required && !String(v).trim()) throw err(`Please fill in "${fld.label}"`);
          if (fld.type === 'email' && v && !isEmail(v)) throw err('Please check your email address');
          data[fld.key] = v;
        }
      }
      // Standard fields (also for forms the app has never seen).
      for (const k of STANDARD_FIELDS) if (data[k] == null && b[k] != null) data[k] = cleanValue(b[k], {key: k, max: k === 'message' ? LIMITS.longText : LIMITS.shortText, linksOk});
      if (data.email && !isEmail(data.email)) throw err('Please check your email address');
      // Custom fields: the older "custom_<key>" boxes, plus any "custom" JSON object.
      const custom = {};
      for (const k of defs) if (b['custom_' + k] != null) custom[k] = cleanValue(b['custom_' + k], {key: k, linksOk});
      Object.assign(custom, cleanCustom(b.custom, linksOk));
      if (!f && !data.email && !data.phone && !data.message && !Object.keys(custom).length) throw err('Please fill in the form first.');
      return {data, custom};
    });
    if (!out) return;
    useToken(b.token);
    const {data, custom} = out;
    await aiAndSave(res, g, {...base, data: {...data, custom}, title: f?.title || formId, successText: f?.success_text,
      contact: {name: data.name, email: data.email, phone: data.phone, source: 'contact-form:' + formId, tag: 'form:' + formId, custom}});
  }));
  r.get(P + '/funnel/:id', W(async (req, res) => {
    const {site, copy, pool} = await ctx(req, 'funnel');
    const f = (await pool.query('select id,title,steps,success_text from funnels where id=$1', [clip(req.params.id, 40)])).rows[0];
    if (!f) throw err('No such funnel', 404);
    res.set('Cache-Control', 'no-store').json({...f, token: issueToken(site.slug, copy)});
  }));
  r.post(P + '/funnel/:id', postLimit, W(async (req, res) => {
    const {site, copy, pool} = await ctx(req, 'funnel');
    const f = (await pool.query('select * from funnels where id=$1', [clip(req.params.id, 40)])).rows[0];
    if (!f) throw err('No such funnel', 404);
    const base = {site, copy, pool, module: 'funnel', formId: f.id};
    const g = await guard(req, res, base);
    if (!g) return;
    const b = req.body || {};
    const answers = await cleanOrStop(res, g, base, linksOk => {
      const a = {};
      for (const s of f.steps) {
        const v = cleanValue(b[s.key] ?? '', {key: s.type === 'email' ? 'email' : s.key, max: 1000, linksOk});
        if (s.required && !String(v).trim()) throw err(`Please answer: ${s.question}`);
        if (s.type === 'email' && v && !isEmail(v)) throw err('Please check your email address');
        if (s.type === 'choice' && v && !(s.options || []).includes(v)) throw err('Please pick one of the choices');
        a[s.key] = v;
      }
      return a;
    });
    if (!answers) return;
    useToken(b.token);
    await aiAndSave(res, g, {...base, data: answers, title: f.title, successText: f.success_text,
      contact: {name: answers.name, email: answers.email, phone: answers.phone, source: 'funnel:' + f.id, tag: 'funnel:' + f.id, custom: {}}});
  }));

  // Bookings: built-in calendar, or a Calendly link.
  const settings = async pool => (await pool.query('select mode,slot_minutes,hours,timezone,calendly_url from booking_settings where id=1')).rows[0] || {mode: 'builtin', slot_minutes: 30, hours: {}, timezone: 'Africa/Johannesburg'};
  async function slotsFor(pool, s, dateStr) {
    const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(dateStr || '');
    if (!m) throw err('Pick a date');
    const [y, mo, d] = [+m[1], +m[2], +m[3]];
    const wd = DAYS[new Date(Date.UTC(y, mo - 1, d)).getUTCDay()];
    const out = [];
    const step = Math.max(10, Math.min(240, +s.slot_minutes || 30)) * 60e3;
    for (const [from, to] of (s.hours?.[wd] || [])) {
      const [fh, fm] = from.split(':').map(Number), [th, tm] = to.split(':').map(Number);
      const start = zonedToUtc(y, mo, d, fh, fm, s.timezone), end = zonedToUtc(y, mo, d, th, tm, s.timezone);
      for (let t = start; t + step <= end; t += step) if (t > Date.now() + 30 * 60e3) out.push(t);
    }
    if (!out.length) return [];
    const taken = new Set((await pool.query("select starts_at from bookings where status='booked' and starts_at >= $1 and starts_at <= $2", [new Date(out[0]), new Date(out[out.length - 1])])).rows.map(r => +new Date(r.starts_at)));
    return out.filter(t => !taken.has(t)).map(t => {
      const p = tzParts(t, s.timezone);
      return {start: new Date(t).toISOString(), label: `${String(p.h).padStart(2, '0')}:${String(p.min).padStart(2, '0')}`};
    });
  }
  r.get(P + '/bookings', W(async (req, res) => {
    const {pool} = await ctx(req, 'bookings');
    const s = await settings(pool);
    res.json({mode: s.mode, calendlyUrl: s.mode === 'calendly' ? s.calendly_url : null, timezone: s.timezone, slotMinutes: s.slot_minutes});
  }));
  r.get(P + '/bookings/slots', W(async (req, res) => {
    const {pool} = await ctx(req, 'bookings');
    const s = await settings(pool);
    res.json({timezone: s.timezone, slots: await slotsFor(pool, s, clip(req.query.date, 10))});
  }));
  r.post(P + '/bookings', postLimit, W(async (req, res) => {
    const {site, copy, pool} = await ctx(req, 'bookings');
    const b = req.body || {};
    if (b.website) return res.json({ok: true});
    const s = await settings(pool);
    if (s.mode !== 'builtin') throw err('Please use the booking link');
    const name = clip(b.name, 120), email = clip(b.email, 200), phone = clip(b.phone, 40), note = clip(b.note, 1000);
    if (!name || !isEmail(email)) throw err('Please give your name and email');
    const start = new Date(String(b.start || ''));
    if (isNaN(start)) throw err('Pick a time');
    const day = new Intl.DateTimeFormat('en-CA', {timeZone: s.timezone}).format(start);
    const free = await slotsFor(pool, s, day);
    if (!free.some(x => x.start === start.toISOString())) throw err('Sorry, that time is no longer free. Please pick another.', 409);
    const contactId = await upsertContact(pool, {name, email, phone, source: 'booking', tag: 'booking', custom: {}});
    try {
      await pool.query('insert into bookings(contact_id,starts_at,ends_at,name,email,phone,note) values($1,$2,$3,$4,$5,$6,$7)', [contactId, start, new Date(+start + (+s.slot_minutes || 30) * 60e3), name, email, phone, note]);
    } catch (e) {
      if (e.code === '23505') throw err('Sorry, someone just took that time. Please pick another.', 409);
      throw e;
    }
    stubMail({clientId: site.client_id, siteId: site.id, copy, to: email, subject: `Your booking with ${site.name}`, body: `Booked for ${start.toISOString()}`});
    res.json({ok: true, message: 'You are booked. See you then!'});
  }));
}
