// Bobby's skills for Sites, SEO, Scheduler and change requests.
// Rules (from the plan): Bobby edits client content and client blocks on the TEST copy only.
// He can ask to publish, but a person must approve. He can never change shared module code;
// he logs a change request instead.
import {db} from './db.js';
import * as S from './sites.js';
import {seoCheck} from './seo.js';
import {modulesFor, moduleById} from './modules.js';
import {createJob, jobPublic, KINDS} from './scheduler.js';
import {storageFor} from './storage.js';

// Bobby's file mode. In TEST mode he may read and change only the test copy. In LIVE mode he may only
// READ the live copy. He never has both at once. Live changes only happen through a publish that a person approves.
export function getMode(clientId) {
  return db.prepare('select mode from bobby_mode where client_id=?').get(clientId)?.mode || 'test';
}
export function setMode(clientId, mode, by) {
  if (mode !== 'test' && mode !== 'live') throw Object.assign(new Error('Mode must be "test" or "live"'), {status: 400});
  db.prepare("insert into bobby_mode(client_id,mode,changed_by) values(?,?,?) on conflict(client_id) do update set mode=excluded.mode, changed_by=excluded.changed_by, changed_at=strftime('%Y-%m-%dT%H:%M:%fZ','now')").run(clientId, mode, String(by || '').slice(0, 120));
  return mode;
}
// The one gate every Bobby file tool goes through.
export function fileAccess(clientId, copy, write = false) {
  const mode = getMode(clientId);
  if (copy !== mode) throw Object.assign(new Error(`You are in ${mode.toUpperCase()} mode, so you cannot open the ${copy} copy. Ask the person if you should switch_mode first.`), {status: 403});
  if (write && copy !== 'test') throw Object.assign(new Error('LIVE files are read-only for you. Switch to test mode to make changes, then push the section or ask to publish.'), {status: 403});
  return copy;
}

const fn = (name, description, properties = {}, required = []) => ({type: 'function', function: {name, description, parameters: {type: 'object', properties, required, additionalProperties: false}}});
const site = {type: 'string', description: 'The site name (slug), like "sunny-bakery".'};
export const SITE_TOOLS = [
  fn('list_sites', 'List this client\'s sites with their test and live links.'),
  fn('get_site_content', 'Get the pages and sections of the copy that matches your mode (TEST mode: test copy; LIVE mode: live copy, read-only). Each section has a "sid" id.', {site}, ['site']),
  fn('update_site_content', 'Replace the TEST copy content of a site (pages and sections) and rebuild the test copy. Section types: hero, text, image (needs alt, width, height; max 1000 px wide), features, module (module: contact-form | funnel | bookings, id), block (name of a client block). The first page must be "index". You can also set seo {siteUrl, type, business{...}, ogImage, gaId, searchConsole} and redirects [{from:"/old.php", to:"/new"}]. Never touches live.', {site, spec: {type: 'object', description: 'The full site content (same shape as get_site_content returns).'}}, ['site', 'spec']),
  fn('save_client_block', 'Save a client block (a one-off piece for this client only, like a price calculator or a slider) on the TEST copy. Plain HTML, CSS and JavaScript. Then place it on a page with a section {type:"block", name}. Going live needs the client and Hannes or Grok Bot to approve.', {site, name: {type: 'string', description: 'Small letters, numbers and dashes, like "price-calculator".'}, html: {type: 'string'}, css: {type: 'string'}, js: {type: 'string'}, description: {type: 'string'}}, ['site', 'name', 'html']),
  fn('seo_check', 'Run the SEO (Search Engine Optimization) check on the copy that matches your mode. Gives each page a score out of 100 and fixes to suggest.', {site}, ['site']),
  fn('request_publish', 'Ask to copy the TEST copy to LIVE. A person must approve it in the Sites page. You cannot publish by yourself.', {site, note: {type: 'string', description: 'What changed, in one or two short sentences.'}}, ['site', 'note']),
  fn('push_section', 'Ask to publish ONE section from TEST to LIVE (the rest of the live page stays the same). Needs TEST mode. A person must approve it on the Sites page; a changed client block also needs Hannes or Grok Bot.', {site, page: {type: 'string', description: 'Page name (slug), like "index".'}, sid: {type: 'string', description: 'The section id ("sid") from get_site_content, like "s-1a2b3c4d5e".'}, note: {type: 'string', description: 'What changed, in one short sentence.'}}, ['site', 'page', 'sid']),
  fn('get_mode', 'Say which mode you are in: "test" (read and change the test copy) or "live" (read the live copy only).'),
  fn('switch_mode', 'Switch between TEST mode and LIVE mode. Only when the person asked. In LIVE mode you can only read live files.', {mode: {type: 'string', enum: ['test', 'live']}, reason: {type: 'string'}}, ['mode']),
  fn('list_modules', 'List the modules (shared features) and whether each is on for this client.'),
  fn('request_module_change', 'Log a change request when the client wants a shared module (like the CRM or contact form) to work differently. You cannot change module code yourself.', {module: {type: 'string', description: 'Module id, like "crm" or "contact-form".'}, text: {type: 'string', description: 'What the client asked for, in their words.'}}, ['text']),
  fn('schedule_job', 'Schedule a job for later or on repeat. Kinds: ' + Object.entries(KINDS).map(([k, v]) => `${k} (${v})`).join('; ') + '. Schedules: "daily 00:00", "weekly mon 08:30", "once 2026-12-01 09:00", "hourly", "every 30 min". Only schedule what the client asked for.', {kind: {type: 'string'}, title: {type: 'string'}, schedule: {type: 'string'}, prompt: {type: 'string', description: 'For bobby_task: what Bobby should do.'}, site: {type: 'string', description: 'For site jobs: the site name.'}, timezone: {type: 'string', description: 'Like "Africa/Johannesburg" or "America/Denver". Optional.'}}, ['kind', 'schedule']),
  fn('list_jobs', 'List this client\'s scheduled jobs and their last results.'),
  fn('cancel_job', 'Cancel one scheduled job. Only when the client asked.', {id: {type: 'number'}}, ['id']),
  fn('get_storage', 'Show how much database and file space this client uses compared with their plan.'),
];
export const SITE_TOOL_NAMES = new Set(SITE_TOOLS.map(t => t.function.name));

function siteBySlug(client, slug) {
  const s = db.prepare('select * from sites where client_id=? and (slug=? or id=?)').get(client.id, String(slug || '').toLowerCase(), +slug || -1);
  if (!s) throw Object.assign(new Error('No site with that name for this client'), {status: 404});
  return s;
}

export async function runSiteTool(client, user, name, args = {}) {
  try {
    if (name === 'list_sites') return S.sitesForClient(client.id).map(s => { const p = S.sitePublic(s, user); return {name: s.slug, title: s.name, testUrl: p.testUrl, liveUrl: p.liveUrl, pendingPublish: p.pendingPublish.length}; });
    if (name === 'get_mode') return {mode: getMode(client.id)};
    if (name === 'switch_mode') return {ok: true, mode: setMode(client.id, args.mode, `${client.agent_name || 'Bobby'} for ${user?.email || 'client'}`), note: args.mode === 'live' ? 'Now in LIVE mode: you can read the live copy only.' : 'Now in TEST mode: you can read and change the test copy.'};
    if (name === 'get_site_content') { const s = siteBySlug(client, args.site); const copy = fileAccess(client.id, getMode(client.id)); return {site: s.slug, copy, spec: S.F.readSpec(s.slug, copy), blocks: S.F.listBlocks(s.slug, copy)}; }
    if (name === 'update_site_content') {
      fileAccess(client.id, 'test', true);
      const s = siteBySlug(client, args.site);
      S.F.writeSpec(s.slug, 'test', args.spec);
      let built = true;
      await S.build(s, 'test').catch(() => { built = false; });
      return {ok: true, copy: 'test', built, testUrl: S.sitePublic(s, user).testUrl, note: 'Only the test copy changed. Ask the client to look, then use request_publish.'};
    }
    if (name === 'save_client_block') {
      fileAccess(client.id, 'test', true);
      const s = siteBySlug(client, args.site);
      const out = S.F.saveBlock(s.slug, args.name, args, `${client.agent_name || 'Bobby'} (AI helper)`);
      return {ok: true, ...out, copy: 'test', note: 'Saved on the test copy. Add a section {type:"block", name} to show it. Going live needs approval from the client and Hannes or Grok Bot.'};
    }
    if (name === 'seo_check') { const s = siteBySlug(client, args.site); return seoCheck(s.slug, fileAccess(client.id, getMode(client.id))); }
    if (name === 'push_section') {
      fileAccess(client.id, 'test');
      const s = siteBySlug(client, args.site);
      const p = S.publishPublic(S.requestSectionPublish(s, user, {page: args.page, sid: args.sid}, 'bobby', args.note));
      return {ok: true, request: p, note: (p.needsAdmin ? 'Waiting for the client AND Hannes or Grok Bot to approve (it is a changed client block).' : 'Waiting for the client to approve it on the Sites page.') + ' Only this one section will go live.'};
    }
    if (name === 'request_publish') {
      fileAccess(client.id, 'test');
      const s = siteBySlug(client, args.site);
      const p = S.publishPublic(S.requestPublish(s, user, 'bobby', args.note));
      return {ok: true, request: p, note: p.needsAdmin ? 'Waiting for the client AND Hannes or Grok Bot to approve (it has a client block).' : 'Waiting for the client to approve it on the Sites page.'};
    }
    if (name === 'list_modules') return modulesFor(client.id).map(m => ({id: m.id, name: m.name, on: m.enabled, version: m.version, comingSoon: m.comingSoon}));
    if (name === 'request_module_change') {
      const text = String(args.text || '').trim().slice(0, 2000);
      if (text.length < 5) return {error: 'Say what should change'};
      const row = db.prepare("insert into change_requests(client_id,module_id,text,requested_by,via) values(?,?,?,?,'bobby') returning id").get(client.id, moduleById(args.module) ? args.module : null, text, user?.email || 'bobby');
      return {ok: true, id: row.id, note: 'Logged. Hannes or Grok Bot will decide if the module should change for everyone.'};
    }
    if (name === 'schedule_job') {
      const s = args.site ? siteBySlug(client, args.site) : null;
      const job = createJob({clientId: client.id, siteId: s?.id || null, kind: args.kind, title: args.title, payload: args.kind === 'bobby_task' ? {prompt: String(args.prompt || '').slice(0, 2000)} : {}, schedule: args.schedule, tz: args.timezone, createdBy: `${client.agent_name || 'Bobby'} for ${user?.email || 'client'}`});
      return {ok: true, job: jobPublic(job)};
    }
    if (name === 'list_jobs') return db.prepare('select * from sched_jobs where client_id=? order by id desc limit 30').all(client.id).map(jobPublic);
    if (name === 'cancel_job') {
      const r = db.prepare("update sched_jobs set status='cancelled' where id=? and client_id=? and status != 'running'").run(+args.id, client.id);
      return r.changes ? {ok: true} : {error: 'No such job'};
    }
    if (name === 'get_storage') return await storageFor(client.id);
  } catch (e) {
    return {error: e.message};
  }
  return {error: 'Unknown tool'};
}

export const modePrompt = clientId => `Your mode right now: ${getMode(clientId).toUpperCase()}. In TEST mode you read and change only the test copy. In LIVE mode you only read the live copy. You never open both. Use switch_mode only when the person asks.`;
export const SITE_PROMPT = [
  'Sites: each site has a TEST copy and a LIVE copy. You only ever change the TEST copy. To go live, use push_section for one section, or request_publish for the whole site; the client approves it on the Sites page (client blocks also need Hannes or Grok Bot).',
  'You may change page content and build client blocks (one-off pieces just for this client). You can NEVER change shared module code (contact form, CRM, bookings, funnels and so on). If the client wants a module to work differently, use request_module_change.',
  'Module tags: place modules with a section {type:"module", module:"contact-form"|"funnel"|"bookings", id}. In text you may also write shortcodes like [pg_contact_form id="main"].',
  'SEO (Search Engine Optimization): every page needs a title (10-60 letters), a description (50-160 letters), one main heading, and pictures with alt text, width and height (top pictures up to 2000 px wide, others up to 1000 px). Use seo_check and suggest fixes on the test copy.',
  'Scheduler: you can schedule jobs with schedule_job when the client asks. Jobs at the same time are spread out a little, and there are daily limits.',
].join('\n');
