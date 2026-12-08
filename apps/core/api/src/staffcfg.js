// Per-server admin config. Admins see every menu item; everyone else is a client
// and only sees Bobby, Web, CRM and Scott. Emails and agent lists come from env
// vars (not from a hard-coded domain name).
const KNOWN = {
  grid: {id: 'grid', name: 'Grok Bot', description: 'The Grok Bot helper in this app. Admins can talk to Grok Bot here.'},
  admin: {id: 'admin', name: 'Admin Bot', description: 'The Admin Bot helper, used for server and site work.'},
  bobby: {id: 'bobby', name: 'Bobby Bot', description: 'The in-app helper: manager, worker, project helper and data helper.'},
  scott: {id: 'scott', name: 'Scott Bot', description: 'The helper for the public site. He will book calendar times and send information emails.'},
};

function splitList(v) {
  return String(v || '').split(',').map(s => s.trim().toLowerCase()).filter(Boolean);
}

export function adminEmails() {
  const fromAdmin = splitList(process.env.ADMIN_EMAILS);
  if (fromAdmin.length) return new Set(fromAdmin);
  const fromAllowed = splitList(process.env.ALLOWED_EMAILS);
  if (fromAllowed.length) return new Set(fromAllowed);
  return new Set();
}

// Admin mode only exists inside the Codegreene and Planet Grid workspaces (kind 'org').
// When an admin switches into a client workspace, they see and act exactly like that client.
export function isAppAdmin(u) {
  if (!u) return false;
  if (u.acting_kind && u.acting_kind !== 'org') return false;
  const email = String(u.email || '').toLowerCase();
  const set = adminEmails();
  if (set.size) return set.has(email);
  return u.role === 'admin' && !['client'].includes(u.role);
}

export function adminAgents() {
  const ids = splitList(process.env.ADMIN_AGENTS);
  return ids.map(id => KNOWN[id]).filter(Boolean);
}

export function agentConnected(id) {
  if (id === 'bobby') return true;
  if (id === 'admin') return !!(process.env.CG_WEBHOOK_URL || process.env.ADMIN_WEBHOOK_URL || '').trim();
  if (id === 'grid') return !!(process.env.GRID_WEBHOOK_URL || '').trim();
  if (id === 'scott') return !!(process.env.SCOTT_WEBHOOK_URL || '').trim();
  return false;
}

export function agentsPublic() {
  return adminAgents().map(a => ({...a, connected: agentConnected(a.id)}));
}

export const CLIENT_MENU_IDS = ['bobby', 'web', 'crm', 'scott'];

// Display names for the bots (Hannes, 8 Dec 2026): Bobby -> "Bobby Bot". A client who renamed their
// helper keeps their own name. Stored values and ids are not changed.
export function botName(stored) {
  const n = String(stored || '').trim();
  return !n || n === 'Bobby' ? 'Bobby Bot' : n;
}
