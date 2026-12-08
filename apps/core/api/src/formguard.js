// Studio forms: one stable, self-describing forms API for every site (plan: "Studio forms and spam check", 8 Dec 2026).
// Spam layers, cheapest first: HTTPS only, a short-lived form ticket (token), an origin check, rate limits,
// the honeypot, no links, strip all HTML tags, size limits. Then the AI spam check (spamcheck.js).
// Repeat spammers are written to a log file that a fail2ban jail on the server reads.
import crypto from 'crypto';
import fs from 'fs';
import path from 'path';
import {BASE_DOMAINS} from './hostnames.js';
import {encrypt, decrypt} from './pgsites.js';

const err = (m, s = 400) => Object.assign(new Error(m), {status: s});
export const LIMITS = {bodyBytes: 20000, shortText: 300, longText: 5000, customKeys: 50, customValue: 1000, depth: 3, listItems: 20};
export const STANDARD_FIELDS = ['name', 'email', 'phone', 'message', 'company', 'subject'];
const APP_ORIGIN = (() => { try { return new URL(process.env.APP_URL || 'https://app.codegreene.com').origin; } catch { return 'https://app.codegreene.com'; } })();
const TOKEN_MIN_MS = 2000;            // a person needs at least 2 seconds to fill in a form
const TOKEN_MAX_MS = 2 * 3600e3;      // tickets last 2 hours
const LOG_DIR = process.env.SECURITY_LOG_DIR || '/security-logs';
const LOG_FILE = path.join(LOG_DIR, 'spam-ips.log');

// ---------- cleaning ----------
// Like PHP strip_tags: drop script/style blocks, comments and every tag. Also drop control characters.
export function stripTags(s) {
  return String(s ?? '')
    .replace(/<(script|style)\b[^>]*>[\s\S]*?<\/\1\s*>/gi, '')
    .replace(/<!--[\s\S]*?-->/g, '')
    .replace(/<\/?[a-z!?][^>]*>/gi, '')
    .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, '')
    .trim();
}
// Links are not allowed in free text: http(s)://, www., [url], <a ...>, and bare "name.com/path" style links.
const LINK = /(https?:\/\/|\bwww\.|\[\/?url\b|<\s*a[\s>]|\b[a-z0-9-]+\.(com|net|org|info|biz|ru|xyz|top|io|co|online|site|shop|click|link)\/\S)/i;
export const hasLink = s => LINK.test(String(s ?? ''));

const keyOf = k => String(k).toLowerCase().replace(/[^a-z0-9_]+/g, '_').replace(/_+/g, '_').replace(/^_+|_+$/g, '').slice(0, 40);
// Clean one posted value (any JSON). Returns the cleaned value, or throws {link:true} when a link is found.
export function cleanValue(v, {key = '', depth = 0, max = LIMITS.customValue, linksOk = new Set()} = {}) {
  if (v == null) return '';
  if (typeof v === 'number' || typeof v === 'boolean') return v;
  if (typeof v === 'string') {
    if (!linksOk.has(key) && key !== 'email' && hasLink(v)) throw Object.assign(err('Please take out web links (like www or http) and send it again.'), {link: key || 'text'});
    return stripTags(v).slice(0, max);
  }
  if (depth >= LIMITS.depth) return '';
  if (Array.isArray(v)) return v.slice(0, LIMITS.listItems).map(x => cleanValue(x, {key, depth: depth + 1, max: LIMITS.shortText, linksOk}));
  if (typeof v === 'object') {
    const out = {};
    for (const [k, x] of Object.entries(v).slice(0, LIMITS.customKeys)) {
      const kk = keyOf(k);
      if (kk) out[kk] = cleanValue(x, {key: kk, depth: depth + 1, max, linksOk});
    }
    return out;
  }
  return '';
}
export const cleanCustom = (obj, linksOk) => (obj && typeof obj === 'object' && !Array.isArray(obj)) ? cleanValue(obj, {linksOk}) : {};

// ---------- form ticket (token) ----------
function tokenKey() {
  const base = process.env.SITE_SECRET_KEY || process.env.BUILDER_TOKEN || '';
  if (!base) throw err('Forms are not set up on this server yet.', 503);
  return crypto.createHmac('sha256', base).update('studio-form-token-v1').digest();
}
const used = new Map(); // nonce -> expiry (single use)
export function issueToken(slug, copy) {
  const body = `${slug}.${copy}.${Date.now()}.${crypto.randomBytes(9).toString('base64url')}`;
  const sig = crypto.createHmac('sha256', tokenKey()).update(body).digest('base64url').slice(0, 32);
  return Buffer.from(body).toString('base64url') + '.' + sig;
}
// Returns null when fine, else the reason.
export function checkToken(token, slug, copy) {
  const [b64, sig] = String(token || '').split('.');
  if (!b64 || !sig) return 'missing';
  let body; try { body = Buffer.from(b64, 'base64url').toString('utf8'); } catch { return 'bad'; }
  const good = crypto.createHmac('sha256', tokenKey()).update(body).digest('base64url').slice(0, 32);
  if (sig.length !== good.length || !crypto.timingSafeEqual(Buffer.from(sig), Buffer.from(good))) return 'bad';
  const [s, c, ts, nonce] = body.split('.');
  if (s !== slug || c !== copy) return 'other site';
  const age = Date.now() - +ts;
  if (!(age >= TOKEN_MIN_MS)) return 'too fast';
  if (age > TOKEN_MAX_MS) return 'expired';
  if (used.has(nonce)) return 'used';
  return null;
}
export function useToken(token) {
  try {
    const nonce = Buffer.from(String(token).split('.')[0], 'base64url').toString('utf8').split('.')[3];
    const now = Date.now();
    for (const [k, exp] of used) if (exp < now) used.delete(k);
    if (nonce) used.set(nonce, now + TOKEN_MAX_MS);
  } catch { /* ignore */ }
}

// ---------- origin check ----------
export function allowedOrigins(site, settings) {
  const set = new Set([APP_ORIGIN]);
  for (const d of BASE_DOMAINS) set.add(`https://${site.slug}.${d}`);
  if (site.custom_domain) { set.add(`https://${site.custom_domain}`); set.add(`https://www.${site.custom_domain.replace(/^www\./, '')}`); }
  for (const o of settings?.allowed_origins || []) { try { set.add(new URL(o).origin); } catch { /* skip */ } }
  return set;
}
// Sites on /s/<slug>/ run sandboxed, so their browser sends "Origin: null" and the app's address as the referrer.
export function originOk(req, site, settings) {
  const o = req.get('origin');
  const allowed = allowedOrigins(site, settings);
  if (o && o !== 'null') return allowed.has(o);
  const ref = req.get('referer') || '';
  if (o === 'null') return ref.startsWith(APP_ORIGIN + '/');
  return false;
}

// ---------- logs ----------
const IPV = /^[0-9a-f:.]{3,45}$/i;
// Never send our own network (Docker, loopback, private ranges) to the firewall.
const PRIVATE = /^(127\.|10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.|169\.254\.|::1$|f[cd][0-9a-f]{2}:|fe80:)/i;
export function clientIp(req) {
  const ip = String(req.ip || '').replace(/^::ffff:/, '');
  return IPV.test(ip) ? ip : '';
}
// One line per stopped post. fail2ban matches: "<time> studio-forms spam ip=<HOST> site=<slug> layer=<layer>"
export function firewallLog(ip, slug, layer) {
  if (!ip || !IPV.test(ip) || PRIVATE.test(ip)) return;
  try {
    fs.mkdirSync(LOG_DIR, {recursive: true});
    try { if (fs.statSync(LOG_FILE).size > 5e6) fs.renameSync(LOG_FILE, LOG_FILE + '.1'); } catch { /* new file */ }
    fs.appendFileSync(LOG_FILE, `${new Date().toISOString()} studio-forms spam ip=${ip} site=${String(slug).replace(/[^a-z0-9-]/g, '')} layer=${String(layer).replace(/[^a-z-]/g, '')}\n`);
    // Group-writable so the server admin (and logrotate) can manage the file from outside the container.
    try { if ((fs.statSync(LOG_FILE).mode & 0o777) !== 0o664) fs.chmodSync(LOG_FILE, 0o664); } catch { /* ignore */ }
  } catch (e) { console.error('firewall log', e.code || e.message); }
}
export async function spamLog(pool, {module, formId, layer, reason, ip, data}) {
  let json = '{}';
  try { json = JSON.stringify(data && typeof data === 'object' ? data : {}).slice(0, 4000); JSON.parse(json); } catch { json = '{}'; }
  await pool.query('insert into spam_log(module,form_id,layer,reason,ip,data) values($1,$2,$3,$4,$5,$6)', [module, formId || null, layer, String(reason || '').slice(0, 300), ip || null, json]).catch(e => console.error('spam log', e.message));
}

// ---------- per-site settings (server side; never taken from the posted form) ----------
export const SETTINGS_DEFAULTS = {ai_check: true, require_token: true, origin_check: true, block_links: true, notify_on: false, notify_to: '', reply_on: false, reply_subject: '', reply_text: '', allowed_origins: [], link_ok_fields: [], encrypt_fields: []};
export async function formSettings(pool) {
  const r = (await pool.query('select * from form_settings where id=1')).rows[0];
  return {...SETTINGS_DEFAULTS, ...(r || {})};
}

// ---------- optional encryption of private answers ----------
export function encryptFields(obj, keys) {
  if (!keys?.length || !obj) return obj;
  const out = {...obj};
  for (const k of keys) if (out[k] != null && out[k] !== '') { try { out[k] = {__enc: encrypt(JSON.stringify(out[k]))}; } catch { /* no key: keep */ } }
  return out;
}
export function decryptDeep(v) {
  if (Array.isArray(v)) return v.map(decryptDeep);
  if (v && typeof v === 'object') {
    if (typeof v.__enc === 'string' && Object.keys(v).length === 1) { try { return JSON.parse(decrypt(v.__enc)); } catch { return '[locked]'; } }
    return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, decryptDeep(x)]));
  }
  return v;
}

// What this API expects, so Bobby Bot (or any site) can build forms against it.
export function describe(slug, copy) {
  const base = `${APP_ORIGIN}/api/public/${slug}/${copy}`;
  return {
    version: 1,
    https: 'Only https:// is accepted.',
    token: {get: `${base}/form-token`, field: 'token', lifeMinutes: TOKEN_MAX_MS / 60e3, note: 'Get a fresh ticket when the page loads. It works once, after at least 2 seconds.'},
    post: {url: `${base}/form/<form-name>`, contentType: 'application/json', formName: 'a-z, 0-9 and dashes, up to 40. A form the app has never seen is still saved to the CRM.'},
    standardFields: STANDARD_FIELDS,
    custom: {field: 'custom', note: 'Any JSON object (up to 50 keys, 3 levels deep). Keys become a-z, 0-9 and _.'},
    honeypot: 'website (leave empty, hide it from people)',
    rules: ['No links (http://, https://, www., [url], <a>) in any text, except fields the site allows.', 'All HTML tags are removed.', `Whole package up to ${LIMITS.bodyBytes} bytes. Short text ${LIMITS.shortText}, long text ${LIMITS.longText}, custom values ${LIMITS.customValue} characters.`],
    reply: {ok: '{ok:true, message}', error: '{error: "plain words to show the visitor"}'},
  };
}
