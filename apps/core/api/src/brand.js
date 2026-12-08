// Brand (the business this deployment belongs to). Rule (Hannes, 8 Dec 2026): each app shows only its own
// business. app.codegreene.com shows only Codegreene; app.planet-grid.com shows only Planet Grid.
// Set BRAND (or HOME_BUSINESS) to "codegreene" or "planetgrid" in the server's .env. Default: codegreene.
import {db} from './db.js';

const RAW = String(process.env.BRAND || process.env.HOME_BUSINESS || '').trim().toLowerCase().replace(/[-_ ]/g, '');
export const BRAND = RAW === 'planetgrid' ? 'planet-grid' : 'codegreene';
if (RAW && RAW !== 'planetgrid' && RAW !== 'codegreene') console.error('BRAND not recognised, using codegreene');
export const BRANDS = {
  codegreene: {name: 'Codegreene', domain: 'codegreene.com'},
  'planet-grid': {name: 'Planet Grid', domain: 'planet-grid.com'},
};
export const BRAND_NAME = BRANDS[BRAND].name;
export const BRAND_DOMAIN = BRANDS[BRAND].domain;
export const brandPublic = () => ({id: BRAND, name: BRAND_NAME, domain: BRAND_DOMAIN});

// SQL test: the client <alias> belongs to this deployment's brand.
export const brandSql = (alias = 'c') => `coalesce(${alias}.org,'codegreene')='${BRAND}'`;
// SQL test: a row whose client_id may be null (flags, runs, logs) is this brand's or not tied to a client.
export const brandRowSql = (col = 'client_id') => `(${col} is null or ${col} in (select id from clients where ${brandSql('clients')}))`;

export function clientInBrand(clientId) {
  if (!clientId) return true;
  return !!db.prepare(`select 1 from clients c where c.id=? and ${brandSql('c')}`).get(+clientId);
}
export function siteInBrand(siteId) {
  return !!db.prepare(`select 1 from sites s join clients c on c.id=s.client_id where s.id=? and ${brandSql('c')}`).get(+siteId);
}
export function slugInBrand(slug) {
  return !!db.prepare(`select 1 from sites s join clients c on c.id=s.client_id where s.slug=? and ${brandSql('c')}`).get(String(slug));
}
