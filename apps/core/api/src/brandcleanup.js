// One-time clean-up, approved by Hannes on 8 Dec 2026 (14:28 SAST):
// "you can remove the planet grid items from codegreene".
// On the Codegreene app only, delete the Planet Grid workspaces (clients planet-grid and pg-demo),
// the planet-grid-demo site, and everything that belongs to them. Runs when the app starts.
// It never runs on a Planet Grid deployment (BRAND=planetgrid), and it is safe to run again:
// when the rows are gone it does nothing. Turn it off with BRAND_CLEANUP=off.
import fs from 'fs';
import path from 'path';
import {db} from './db.js';
import {BRAND} from './brand.js';

const OTHER = {
  codegreene: {clientSlugs: ['planet-grid', 'pg-demo'], siteSlugs: ['planet-grid-demo']},
  'planet-grid': null, // not approved; nothing is removed on a Planet Grid deployment
};
const SITES_DIR = process.env.SITES_DIR || '/sites';

function hasColumn(table, col) {
  return db.prepare(`pragma table_info(${table})`).all().some(c => c.name === col);
}

export function brandCleanup() {
  const other = OTHER[BRAND];
  if (!other || process.env.BRAND_CLEANUP === 'off') return null;
  const marks = a => a.map(() => '?').join(',');
  const clients = db.prepare(`select id, slug from clients where slug in (${marks(other.clientSlugs)})`).all(...other.clientSlugs);
  const cids = clients.map(c => c.id);
  const siteWhere = [`slug in (${marks(other.siteSlugs)})`];
  const siteArgs = [...other.siteSlugs];
  if (cids.length) { siteWhere.push(`client_id in (${marks(cids)})`); siteArgs.push(...cids); }
  const sites = db.prepare(`select id, slug from sites where ${siteWhere.join(' or ')}`).all(...siteArgs);
  const sids = sites.map(s => s.id);
  if (!cids.length && !sids.length) { removeSiteFiles(other.siteSlugs); return null; }

  const removed = {};
  const del = (table, col, ids) => {
    if (!ids.length || !hasColumn(table, col)) return;
    const n = db.prepare(`delete from ${table} where ${col} in (${marks(ids)})`).run(...ids).changes;
    if (n) removed[`${table}.${col}`] = (removed[`${table}.${col}`] || 0) + n;
  };
  db.transaction(() => {
    // Rows that point at a user or client without "on delete cascade".
    for (const t of ['users', 'sessions']) {
      const col = t === 'users' ? 'client_id' : 'acting_client_id';
      if (cids.length && hasColumn(t, col)) {
        const n = db.prepare(`update ${t} set ${col}=null where ${col} in (${marks(cids)})`).run(...cids).changes;
        if (n) removed[`${t}.${col} (cleared)`] = n;
      }
    }
    // Tables without a foreign key to clients/sites.
    for (const t of ['storage_usage', 'flags', 'mail_outbox', 'ai_prompt_log', 'change_log', 'sched_runs']) del(t, 'client_id', cids);
    del('mail_outbox', 'site_id', sids);
    // Sites (cascades site_copies and publish_requests), then clients (cascades features, modules, memberships...).
    del('sites', 'id', sids);
    del('clients', 'id', cids);
  })();
  console.log('brand clean-up: removed', JSON.stringify({clients: clients.map(c => `${c.id}:${c.slug}`), sites: sites.map(s => `${s.id}:${s.slug}`), rows: removed}));

  removeSiteFiles(other.siteSlugs);
  return removed;
}

// Site files on disk (/sites/<slug>), only for the other business's site slugs.
function removeSiteFiles(slugs) {
  for (const slug of slugs) {
    if (!/^[a-z0-9-]{1,63}$/.test(slug)) continue;
    const dir = path.join(SITES_DIR, slug);
    try {
      if (fs.existsSync(dir)) { fs.rmSync(dir, {recursive: true, force: true}); console.log('brand clean-up: removed site files', dir); }
    } catch (e) { console.error('brand clean-up: could not remove site files', dir, e.message); }
  }
}
