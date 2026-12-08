// Workspaces: one sign-in can switch between Codegreene (admin mode), Planet Grid (admin mode)
// and client sites (client mode). The current workspace is kept on the session (acting_client_id).
// Admin mode only exists inside the two "org" workspaces; everywhere else you act as that client.
import {db} from './db.js';
import {upsertClient, setFeatures, getClient} from './clients.js';
import {STAFF_DEFAULTS, CLIENT_DEFAULTS} from './features.js';
import {adminEmails, isAppAdmin} from './staffcfg.js';
import {seedModules} from './modules.js';
import {pgConfigured} from './pgsites.js';
import * as S from './sites.js';
import {BRAND, BRANDS, brandSql} from './brand.js';

const err = (m, s = 400) => Object.assign(new Error(m), {status: s});
export const ORGS = {codegreene: 'Codegreene', 'planet-grid': 'Planet Grid'};
const DEMOS = [
  {slug: 'cg-demo', name: 'Codegreene Demo', org: 'codegreene', sites: ['codegreene-demo', 'cg-demo-site'], siteName: 'Codegreene Demo Site'},
  {slug: 'pg-demo', name: 'Planet Grid Demo', org: 'planet-grid', sites: ['planet-grid-demo', 'pg-demo-site'], siteName: 'Planet Grid Demo Site'},
];

export function seedWorkspaces() {
  db.prepare("update clients set kind='org', org='codegreene' where slug='codegreene'").run();
  // Only this deployment's own business gets an admin workspace here (brand rule, 8 Dec 2026).
  // Rows for the other business are left in the database untouched, but never shown.
  if (BRAND === 'planet-grid' && !db.prepare("select 1 from clients where slug='planet-grid'").get()) {
    const pg = upsertClient({slug: 'planet-grid', name: 'Planet Grid', domain: 'planet-grid.com', site_url: 'https://planet-grid.com'});
    setFeatures(pg.id, STAFF_DEFAULTS);
  }
  db.prepare("update clients set kind='org', org='planet-grid' where slug='planet-grid'").run();
  for (const d of DEMOS.filter(d => d.org === BRAND)) {
    const had = db.prepare('select id from clients where slug=?').get(d.slug);
    const c = upsertClient({slug: d.slug, name: d.name, domain: null, site_url: null});
    db.prepare("update clients set kind='demo', org=?, is_test=1, plan_id='test' where id=?").run(d.org, c.id);
    if (!had) setFeatures(c.id, CLIENT_DEFAULTS);
    seedModules(c.id);
  }
  for (const email of adminEmails()) {
    const u = db.prepare('select id from users where email=?').get(email);
    if (u) ensureStaffMemberships(u.id);
  }
}

// Staff (admin emails) can always open this brand's admin workspace and this brand's demo.
const done = new Set();
export function ensureStaffMemberships(userId) {
  if (done.has(userId)) return;
  const ins = db.prepare("insert or ignore into memberships(user_id,client_id,role) values(?,?,'staff')");
  for (const slug of [BRAND, ...DEMOS.filter(d => d.org === BRAND).map(d => d.slug)]) {
    const c = db.prepare('select id from clients where slug=?').get(slug);
    if (c) ins.run(userId, c.id);
  }
  done.add(userId);
}

// Called for every signed-in request: picks the workspace this session is acting in.
export function applyActing(u, actingId) {
  u.home_client_id = u.client_id;
  if (adminEmails().has(String(u.email || '').toLowerCase())) ensureStaffMemberships(u.id);
  if (actingId && actingId !== u.client_id
    && db.prepare('select 1 from memberships where user_id=? and client_id=?').get(u.id, actingId)
    && db.prepare(`select 1 from clients c where c.id=? and ${brandSql('c')}`).get(actingId)) u.client_id = actingId;
  // If the user's own account belongs to the other business, act in this brand's admin workspace instead.
  const home = u.client_id ? db.prepare(`select kind, org from clients c where c.id=? and ${brandSql('c')}`).get(u.client_id) : true;
  if (!home && adminEmails().has(String(u.email || '').toLowerCase())) {
    const own = db.prepare('select id from clients where slug=?').get(BRAND);
    if (own) u.client_id = own.id;
  }
  const c = u.client_id ? db.prepare('select kind, org from clients where id=?').get(u.client_id) : null;
  u.acting_kind = c?.kind || 'client';
  u.acting_org = c?.org || 'codegreene';
  return u;
}

function listFor(u) {
  const rows = db.prepare(`select c.id, c.slug, c.name, c.kind, c.org from clients c where (c.id=? or c.id in (select client_id from memberships where user_id=?)) and ${brandSql('c')}`).all(u.home_client_id, u.id);
  const staff = adminEmails().has(String(u.email || '').toLowerCase());
  const order = {org: 0, demo: 1, client: 2};
  return rows.map(c => ({
    id: c.id, slug: c.slug, name: c.name, kind: c.kind, org: c.org, orgName: BRANDS[c.org]?.name || c.org,
    mode: c.kind === 'org' && staff ? 'admin' : 'client',
    current: c.id === u.client_id,
    sites: db.prepare('select id, slug, name from sites where client_id=? order by id').all(c.id),
  })).sort((a, b) => (order[a.kind] - order[b.kind]) || a.org.localeCompare(b.org) || a.name.localeCompare(b.name));
}

export function workspaceRoutes(r, {W}) {
  r.get('/workspaces', W(async (req, res) => {
    const list = listFor(req.user);
    res.json({current: list.find(w => w.current) || null, list, isStaff: adminEmails().has(String(req.user.email || '').toLowerCase()), orgs: {[BRAND]: BRANDS[BRAND].name}, brand: {id: BRAND, name: BRANDS[BRAND].name}});
  }));
  r.post('/workspaces/switch', W(async (req, res) => {
    const id = +req.body?.clientId;
    const ok = (id === req.user.home_client_id || db.prepare('select 1 from memberships where user_id=? and client_id=?').get(req.user.id, id))
      && db.prepare(`select 1 from clients c where c.id=? and ${brandSql('c')}`).get(id);
    if (!ok) throw err('You cannot open that workspace', 403);
    db.prepare('update sessions set acting_client_id=? where token_hash=?').run(id === req.user.home_client_id ? null : id, req.user.token_hash);
    res.json({ok: true, clientId: id});
  }));
  // "Add a site": staff get a new client workspace for the site and are switched into it (client mode).
  // Client users add the site to their own account (their plan limit applies).
  r.post('/workspaces/add-site', W(async (req, res) => {
    if (!pgConfigured()) throw err('Site databases are not set up on this server yet.', 503);
    const name = String(req.body?.name || '').trim().slice(0, 80);
    if (name.length < 2) throw err('Please give the site a name.');
    const slug = S.validSlug(req.body?.slug);
    const staff = adminEmails().has(String(req.user.email || '').toLowerCase());
    if (!staff) {
      const site = await S.createSite(req.user, req.user.client_id, {slug, name});
      return res.json({ok: true, clientId: req.user.client_id, siteId: site.id, switched: false});
    }
    const org = BRAND; // new sites always belong to this app's own business
    let cslug = 'site-' + slug, n = 2;
    while (db.prepare('select 1 from clients where slug=?').get(cslug)) cslug = `site-${slug}-${n++}`;
    const c = upsertClient({slug: cslug, name, domain: null, site_url: null});
    db.prepare("update clients set kind='client', org=?, plan_id='base' where id=?").run(org, c.id);
    setFeatures(c.id, CLIENT_DEFAULTS);
    seedModules(c.id);
    db.prepare("insert or ignore into memberships(user_id,client_id,role) values(?,?,'owner')").run(req.user.id, c.id);
    const site = await S.createSite(req.user, c.id, {slug, name});
    db.prepare('update sessions set acting_client_id=? where token_hash=?').run(c.id, req.user.token_hash);
    res.json({ok: true, clientId: c.id, siteId: site.id, switched: true});
  }));
}

// Make the demo sites once the site database is ready (runs in the background at start-up).
export async function ensureDemoSites() {
  if (!pgConfigured()) return;
  for (const d of DEMOS.filter(d => d.org === BRAND)) {
    const c = getClient(db.prepare('select id from clients where slug=?').get(d.slug)?.id);
    if (!c || db.prepare('select 1 from sites where client_id=?').get(c.id)) continue;
    for (const slug of d.sites) {
      try { await S.createSite(null, c.id, {slug, name: d.siteName}); console.log('demo site made:', slug); break; }
      catch (e) { console.error('demo site', slug, e.message); }
    }
  }
}
export {isAppAdmin};
