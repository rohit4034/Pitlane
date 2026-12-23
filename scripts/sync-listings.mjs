// Free daily live-listings sync for Pitlane.
//
// Source: OpenSooq UAE public search pages (Dubai cars for sale), which are
// server-rendered with structured JSON-LD + spec cards. Dubizzle/YallaMotor
// refuse non-UAE/datacenter traffic (HTTP 403), so OpenSooq is the working
// free source. Polite by design: a handful of pages, 1.5s apart, no login,
// no bot-wall bypass. If the source blocks us, the run fails loudly and
// existing data is left untouched (expiry only advances on success).
//
// Behaviour:
// - Upserts newest Dubai listings by (source, source_listing_id).
// - Tracks previous price when the asking price changes.
// - Listings from this source unseen in 2 consecutive successful syncs are
//   marked 'closed' and disappear from /api/cars.
// - Legacy snapshot rows (any other source) are closed on first sync.
// - --regen-demo rebuilds the 3 demo enquiry reports from fresh listings.
//
// Usage: DATABASE_URL=postgres://... node scripts/sync-listings.mjs [--pages=8] [--regen-demo]
import {readFile} from 'node:fs/promises';
import {neon} from '@neondatabase/serverless';

let sql; // set by runSync() / CLI entry
const SOURCE = 'OpenSooq';
const PAGES = Number((process.argv.find(a => a.startsWith('--pages=')) || '--pages=8').split('=')[1]);
const REGEN_DEMO = process.argv.includes('--regen-demo');
const UA = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.4 Safari/605.1.15';
const sleep = ms => new Promise(r => setTimeout(r, ms));

// --- body-type inference (OpenSooq cards don't carry body type) ---
const SUV = ['land cruiser','prado','patrol','fortuner','pajero','x-trail','xtrail','rav4','cr-v','crv','tucson','santa fe','sorento','sportage','kicks','juke','duster','creta','seltos','highlander','4runner','sequoia','armada','pathfinder','murano','rogue','outlander','asx','eclipse cross','tiguan','touareg','qashqai','cx-5','cx-9','cx5','cx9','x1','x3','x4','x5','x6','x7','glc','gle','gls','gla','glb','q3','q5','q7','q8','range rover','discovery','defender','evoque','velar','wrangler','grand cherokee','cherokee','compass','renegade','explorer','expedition','edge','escape','bronco','tahoe','suburban','yukon','escalade','lx 570','lx570','gx 460','gx460','rx 350','rx350','nx 200','nx200','ux 200','ux200','mokka','trax','equinox','traverse','blazer','captiva','groove','teramont','atlas','kodiaq','karoq','3008','5008','2008','c5','ds7','f-pace','e-pace','stelvio','tonale','urus','cayenne','macan','bentayga','cullinan','dbx','hiace','urvan','sienna','carnival','odyssey'];
const PICKUP = ['hilux','navara','ranger','d-max','dmax','l200','triton','f-150','f150','silverado','sierra','ram','tundra','tacoma','colorado','amarok','bt-50','poer','wingle'];
const HATCH = ['yaris','corolla hatchback','golf','polo','fiesta','focus hatchback','i10','i20','i30','picanto','rio','swift','baleno','micra','sunny hatchback','tiida','a-class','a class','1 series','mini','500','clio','megane hatchback','208','308 hatchback','c3','c4','astra hatchback','corsa','spark','beat','figo','kwid','sandero','jimny'];
const COUPE = ['mustang','camaro','challenger','charger','corvette','supra','gt86','gt 86','brz','370z','400z','z4','audi tt','a5','s5','rs5','4 series','2 series','c-class coupe','e-class coupe','cls','rc f','rc350','lc 500','lc500','gt-r','gtr','911','cayman','boxster','f-type','granturismo','ghibli','quattroporte'];
const VAN = ['hiace','urvan','transit','sprinter','vito','viano','v-class','multivan','caravelle','staria','starex','h1','express','proace','expert','jump','kangoo','caddy','doblo','partner','berlingo'];
function bodyType(make, model, title) {
  const hay = `${model} ${title}`.toLowerCase();
  const has = list => list.some(k => new RegExp(`(^|[^a-z0-9])${k.replace(/[.*+?^${'{}'}()|[\]\\]/g, '\\$&')}([^a-z0-9]|$)`).test(hay));
  if (has(VAN)) return 'Van';
  if (has(PICKUP)) return 'Pickup';
  if (has(COUPE)) return 'Coupe';
  if (has(SUV)) return 'SUV';
  if (has(HATCH)) return 'Hatchback';
  return 'Sedan';
}

function decodeEntities(s) {
  return s.replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"').replace(/&#39;|&apos;/g, "'").replace(/&nbsp;/g, ' ');
}

// Parse one OpenSooq search page: JSON-LD gives id/title/price/location/image;
// the rendered card text gives year/make/model/km/specs.
export function parsePage(html) {
  const ld = html.match(/<script id="serp-json-ld-0" type="application\/ld\+json">([\s\S]*?)<\/script>/);
  if (!ld) return [];
  let graph;
  try { graph = JSON.parse(ld[1])['@graph'] || []; } catch { return []; }
  const list = graph.find(g => g['@type'] === 'ItemList');
  if (!list) return [];

  // Card spec tokens keyed by listing id (first rendered occurrence per id).
  const cards = new Map();
  const cardRe = /href="\/en\/search\/(\d+)">([\s\S]*?)(?=href="\/en\/search\/\d+"|<\/main>)/g;
  let m;
  while ((m = cardRe.exec(html)) !== null) {
    if (cards.has(m[1])) continue;
    const text = decodeEntities(m[2].replace(/<script[\s\S]*?<\/script>/g, ' ').replace(/<[^>]+>/g, '|'));
    const tokens = text.split('|').map(t => t.trim()).filter(Boolean);
    if (tokens.some(t => /AED/.test(t))) cards.set(m[1], tokens);
  }

  const out = [];
  for (const entry of list.itemListElement || []) {
    const v = entry.item || {};
    const id = (v.url || '').match(/\/search\/(\d+)/)?.[1];
    const price = Number(v.offers?.price);
    if (!id || !price || price <= 0) continue;
    const tokens = cards.get(id) || [];
    // tokens: [age, photos?, Verified User?, "44,000 AED", title, year, make, model, trim?, Used, "95,000 km", fuel, specs, location, ...]
    const priceIdx = tokens.findIndex(t => /^[\d,]+\s*AED$/.test(t));
    const after = priceIdx >= 0 ? tokens.slice(priceIdx + 1) : [];
    const yearIdx = after.findIndex(t => /^(19|20)\d{2}$/.test(t));
    const year = yearIdx >= 0 ? Number(after[yearIdx]) : Number((v.name || '').match(/\b(19|20)\d{2}\b/)?.[0]);
    const make = yearIdx >= 0 ? after[yearIdx + 1] : '';
    const model = yearIdx >= 0 ? after[yearIdx + 2] : '';
    const kmToken = after.find(t => /^[\d,]+\s*km$/i.test(t));
    const mileage = kmToken ? Number(kmToken.replace(/[^\d]/g, '')) : null;
    const specs = after.find(t => /specs/i.test(t)) || 'GCC Specs';
    const addr = v.offers?.areaServed?.address || {};
    const location = [addr.addressLocality, addr.addressRegion].filter(Boolean).join(', ') || 'Dubai';
    if (!year || !make || !model || mileage === null) continue;
    out.push({
      source_listing_id: id,
      stock_number: `OS-${id}`,
      title: (v.name || `${make} ${model}`).slice(0, 200),
      make: make.slice(0, 80), model: model.slice(0, 120),
      body_type: bodyType(make, model, v.name || ''),
      model_year: year, mileage_km: mileage, asking_price_aed: price,
      source_url: `https://ae.opensooq.com/en/search/${id}`,
      image_url: v.image?.url || null,
      location, regional_specs: specs.replace(/\s+/g, ' ').slice(0, 80),
    });
  }
  return out;
}

async function fetchPage(page) {
  const url = `https://ae.opensooq.com/en/dubai/cars/cars-for-sale${page > 1 ? `?page=${page}` : ''}`;
  const res = await fetch(url, {headers: {'User-Agent': UA, 'Accept-Language': 'en'}, signal: AbortSignal.timeout(30000)});
  if (!res.ok) throw new Error(`OpenSooq page ${page}: HTTP ${res.status}`);
  return res.text();
}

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

export async function runSync(databaseUrl, {pages = PAGES, regenDemo = REGEN_DEMO} = {}) {
  sql = neon(databaseUrl);
  // Apply migration (idempotent).
  try {
    for (const stmt of statements(await readFile(new URL('../db/003_live_sync.sql', import.meta.url), 'utf8'))) {
      await sql.query(stmt);
    }
  } catch (e) { if (e.code !== 'ENOENT') throw e; /* schema already applied; file not bundled in serverless */ }

  const [{id: runId}] = await sql.query(
    `insert into public.sync_runs (source) values ($1) returning id`, [SOURCE]);
  try {
    const seen = new Map();
    for (let page = 1; page <= pages; page++) {
      const listings = parsePage(await fetchPage(page));
      for (const l of listings) if (!seen.has(l.source_listing_id)) seen.set(l.source_listing_id, l);
      console.log(`page ${page}: ${listings.length} listings (total unique ${seen.size})`);
      if (page < pages) await sleep(1500);
    }
    if (seen.size < 30) throw new Error(`Only ${seen.size} listings parsed; refusing to expire existing data`);

    const now = new Date().toISOString();
    let upserted = 0;
    for (const l of seen.values()) {
      await sql.query(
        `insert into public.market_listings
           (stock_number, make, model, body_type, model_year, mileage_km, asking_price_aed, status,
            source, source_listing_id, title, image_url, source_url, source_observed_at,
            first_seen_at, last_seen_at, missed_syncs, location, regional_specs, body_type_source)
         values ($1,$2,$3,$4,$5,$6,$7,'active',$8,$9,$10,$11,$12,$13,$13,$13,0,$14,$15,'Inferred from model; verify with seller')
         on conflict (source, source_listing_id) where source_listing_id is not null do update set
           make=excluded.make, model=excluded.model, body_type=excluded.body_type,
           model_year=excluded.model_year, mileage_km=excluded.mileage_km,
           previous_price_aed = case when public.market_listings.asking_price_aed <> excluded.asking_price_aed
                                     then public.market_listings.asking_price_aed
                                     else public.market_listings.previous_price_aed end,
           asking_price_aed=excluded.asking_price_aed, status='active',
           title=excluded.title, image_url=excluded.image_url, source_url=excluded.source_url,
           source_observed_at=excluded.source_observed_at, last_seen_at=excluded.last_seen_at,
           missed_syncs=0, location=excluded.location, regional_specs=excluded.regional_specs,
           updated_at=now()`,
        [l.stock_number, l.make, l.model, l.body_type, l.model_year, l.mileage_km, l.asking_price_aed,
         SOURCE, l.source_listing_id, l.title, l.image_url, l.source_url, now, l.location, l.regional_specs]);
      upserted++;
    }

    // Expiry: this source's active listings not seen now miss one sync;
    // 2 consecutive misses -> closed. Legacy snapshot rows close at once.
    const missed = await sql.query(
      `update public.market_listings set missed_syncs = missed_syncs + 1, updated_at = now()
       where source = $1 and status = 'active' and (last_seen_at is null or last_seen_at < $2)
       returning id`, [SOURCE, now]);
    const closed = await sql.query(
      `update public.market_listings set status = 'closed', updated_at = now()
       where status = 'active' and (source <> $1 or missed_syncs >= 2)
       returning id`, [SOURCE]);

    await sql.query(
      `update public.sync_runs set finished_at = now(), status = 'success',
         fetched_count = $2, upserted_count = $3, closed_count = $4 where id = $1`,
      [runId, seen.size, upserted, closed.length]);
    console.log(`sync ok: fetched=${seen.size} upserted=${upserted} missed=${missed.length} closed=${closed.length}`);

    if (regenDemo) await regenDemo();
    const counts = await sql.query(
      `select status, count(*)::int as n from public.market_listings group by status order by status`);
    console.log('market_listings:', counts.map(c => `${c.status}=${c.n}`).join(' '));
    return {fetched: seen.size, upserted, closed: closed.length,
            active: counts.find(c => c.status === 'active')?.n ?? 0};
  } catch (error) {
    await sql.query(
      `update public.sync_runs set finished_at = now(), status = 'failed', error = $2 where id = $1`,
      [runId, String(error.message || error).slice(0, 500)]).catch(() => {});
    throw error;
  }
}

async function regenDemo() {
  await sql.query(`delete from public.enquiry_runs where request_id like 'demo-enquiry-%'`);
  const demos = [
    {id: 'demo-enquiry-001', name: 'Alex Morgan (demo)', make: 'BMW', body: 'SUV', budget: 150000, timeline: 'within_30_days', priority: 'high'},
    {id: 'demo-enquiry-002', name: 'Sara Khan (demo)', make: 'Toyota', body: 'SUV', budget: 100000, timeline: 'this_week', priority: 'high'},
    {id: 'demo-enquiry-003', name: 'Omar Ali (demo)', make: '', body: 'Sedan', budget: 80000, timeline: 'researching', priority: 'low'},
  ];
  for (const d of demos) {
    const cars = await sql.query(
      `select stock_number,make,model,body_type,model_year,mileage_km,asking_price_aed::float8 as asking_price_aed,status,source,source_url,source_observed_at,location,regional_specs
       from public.market_listings where status='active' and asking_price_aed <= $1
         and ($2 = '' or lower(make) = lower($2)) and ($3 = '' or body_type = $3)
       order by last_seen_at desc, asking_price_aed asc limit 3`, [d.budget, d.make, d.body]);
    const shortlist = cars.map(c => ({...c, match_reasons: ['Within budget', 'Live listing', ...(d.body ? [`${d.body} body type`] : []), ...(d.make ? [`Preferred make: ${d.make}`] : [])]}));
    const prefs = {request_id: d.id, customer_name: d.name, preferred_make: d.make, body_type: d.body,
      budget_aed: d.budget, purchase_timeline: d.timeline, notes: 'Demo report regenerated from live OpenSooq listings'};
    const claim = (await sql.query('select public.claim_enquiry($1,$2,$3) as r', [d.id, JSON.stringify(prefs), 90]))[0].r;
    if (claim.status === 'claimed') {
      await sql.query('select public.finalize_enquiry($1,$2,$3,$4,$5,$6,$7,$8)',
        [d.id, claim.claim_token, JSON.stringify(prefs), JSON.stringify(shortlist), d.priority,
         JSON.stringify([`${shortlist.length} live Dubai listings matched the brief within AED ${d.budget}.`,
           'Live asking prices from OpenSooq; reconfirm availability with the seller.']),
         `Demo advisor brief for ${d.name}: ${shortlist.length} ${d.body || 'matching'} option(s) within AED ${d.budget}` +
         (shortlist[0] ? `, starting with the ${shortlist[0].model_year} ${shortlist[0].make} ${shortlist[0].model} at AED ${shortlist[0].asking_price_aed}.` : '.'),
         new Date().toISOString()]);
    }
    console.log(`demo ${d.id}: ${shortlist.length} cars`);
  }
}

if (import.meta.url === `file://${process.argv[1]}`) {
  if (!process.env.DATABASE_URL) { console.error('Set DATABASE_URL'); process.exit(1); }
  runSync(process.env.DATABASE_URL).catch(error => { console.error('sync failed:', error.message); process.exit(1); });
}
