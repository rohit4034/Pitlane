// Seeds Neon Postgres: schema, inventory seed, 50 Dubai market listings,
// and 3 demo enquiry reports (via claim_enquiry/finalize_enquiry RPCs).
// Usage: DATABASE_URL=postgres://... node scripts/seed-neon.mjs
import {readFile} from 'node:fs/promises';
import {neon} from '@neondatabase/serverless';

const url = process.env.DATABASE_URL;
if (!url) throw new Error('Set DATABASE_URL');
const sql = neon(url);

// Neon HTTP driver runs one statement per query; split respecting $$ bodies.
function statements(text) {
  const out = []; let cur = '', i = 0;
  while (i < text.length) {
    if (text.startsWith('$$', i)) { const end = text.indexOf('$$', i + 2); cur += text.slice(i, end + 2); i = end + 2; continue; }
    if (text[i] === ';') { if (cur.trim()) out.push(cur.trim()); cur = ''; i++; continue; }
    cur += text[i++];
  }
  if (cur.trim()) out.push(cur.trim());
  return out;
}
for (const file of ['../db/001_schema.sql', '../db/002_seed_inventory.sql']) {
  for (const stmt of statements(await readFile(new URL(file, import.meta.url), 'utf8'))) await sql.query(stmt);
}

const snapshot = JSON.parse(await readFile(new URL('../data/dubai-listings.json', import.meta.url), 'utf8'));
const rows = snapshot.listings.map(v => ({...v, status: 'advertised', source: 'YallaMotor demo snapshot',
  source_observed_at: snapshot.source_observed_at, location: 'Dubai',
  regional_specs: v.regional_specs || 'GCC Specs',
  body_type_source: 'Model-category enrichment; verify specific body configuration with seller'}));
for (const r of rows) {
  await sql.query(`insert into public.market_listings
    (stock_number,make,model,body_type,model_year,mileage_km,asking_price_aed,status,source,source_url,source_observed_at,location,regional_specs,body_type_source)
    values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14)
    on conflict (stock_number) do update set make=excluded.make,model=excluded.model,body_type=excluded.body_type,
      model_year=excluded.model_year,mileage_km=excluded.mileage_km,asking_price_aed=excluded.asking_price_aed,
      status=excluded.status,source=excluded.source,source_url=excluded.source_url,
      source_observed_at=excluded.source_observed_at,location=excluded.location,
      regional_specs=excluded.regional_specs,body_type_source=excluded.body_type_source,updated_at=now()`,
    [r.stock_number, r.make, r.model, r.body_type, r.model_year, r.mileage_km, r.asking_price_aed,
     r.status, r.source, r.source_url, r.source_observed_at, r.location, r.regional_specs, r.body_type_source]);
}

// Demo enquiry reports built from the seeded listings so history is not empty.
const demos = [
  {id: 'demo-enquiry-001', name: 'Alex Morgan (demo)', make: 'BMW', body: 'SUV', budget: 150000, timeline: 'within_30_days', priority: 'high'},
  {id: 'demo-enquiry-002', name: 'Sara Khan (demo)', make: 'Toyota', body: 'SUV', budget: 100000, timeline: 'this_week', priority: 'high'},
  {id: 'demo-enquiry-003', name: 'Omar Ali (demo)', make: '', body: 'Sedan', budget: 80000, timeline: 'researching', priority: 'low'},
];
for (const d of demos) {
  const cars = await sql.query(
    `select stock_number,make,model,body_type,model_year,mileage_km,asking_price_aed::float8 as asking_price_aed,status,source_url
     from public.market_listings where status='advertised' and asking_price_aed <= $1
       and ($2 = '' or lower(make) = lower($2)) and ($3 = '' or body_type = $3)
     order by asking_price_aed asc limit 3`, [d.budget, d.make, d.body]);
  const shortlist = cars.map(c => ({...c, match_reasons: ['Within budget', ...(d.body ? [`${d.body} body type`] : []), ...(d.make ? [`Preferred make: ${d.make}`] : [])]}));
  const prefs = {request_id: d.id, customer_name: d.name, preferred_make: d.make, body_type: d.body,
    budget_aed: d.budget, purchase_timeline: d.timeline, notes: 'Demo report seeded during Neon migration'};
  const claim = (await sql.query('select public.claim_enquiry($1,$2,$3) as r',
    [d.id, JSON.stringify(prefs), 90]))[0].r;
  if (claim.status === 'claimed') {
    await sql.query('select public.finalize_enquiry($1,$2,$3,$4,$5,$6,$7,$8)',
      [d.id, claim.claim_token, JSON.stringify(prefs), JSON.stringify(shortlist), d.priority,
       JSON.stringify([`${shortlist.length} advertised Dubai listings matched the brief within AED ${d.budget}.`,
         'Prices are demo-snapshot asking prices; reconfirm availability with the seller.']),
       `Demo advisor brief for ${d.name}: ${shortlist.length} ${d.body || 'matching'} option(s) within AED ${d.budget}` +
       (shortlist[0] ? `, starting with the ${shortlist[0].model_year} ${shortlist[0].make} ${shortlist[0].model} at AED ${shortlist[0].asking_price_aed}.` : '.'),
       new Date().toISOString()]);
  }
}

for (const t of ['inventory', 'market_listings', 'enquiry_runs', 'enquiry_reports', 'workflow_errors']) {
  const [{count}] = await sql.query(`select count(*)::int as count from public.${t}`);
  console.log(`${t}: ${count}`);
}
