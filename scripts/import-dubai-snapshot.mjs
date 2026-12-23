// Imports the 50 Dubai listing snapshots into Neon market_listings.
// Usage: DATABASE_URL=postgres://... node scripts/import-dubai-snapshot.mjs
import {readFile,writeFile} from 'node:fs/promises';
import assert from 'node:assert/strict';
import {neon} from '@neondatabase/serverless';
const snapshot=JSON.parse(await readFile('data/dubai-listings.json','utf8'));
const rows=snapshot.listings.map(v=>({...v,status:'advertised',source:'YallaMotor demo snapshot',source_observed_at:snapshot.source_observed_at,location:'Dubai',regional_specs:v.regional_specs||'GCC Specs',body_type_source:'Model-category enrichment; verify specific body configuration with seller'}));
for(const row of rows){assert(row.make&&row.model&&row.source_url&&row.asking_price_aed>0&&Number.isInteger(row.mileage_km)&&row.mileage_km>=0);assert.equal(new URL(row.source_url).hostname,'uae.yallamotor.com');}
if(!process.env.DATABASE_URL)throw new Error('Set DATABASE_URL');
const sql=neon(process.env.DATABASE_URL);
for(const r of rows)await sql.query(`insert into public.market_listings (stock_number,make,model,body_type,model_year,mileage_km,asking_price_aed,status,source,source_url,source_observed_at,location,regional_specs,body_type_source) values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14) on conflict (stock_number) do update set make=excluded.make,model=excluded.model,body_type=excluded.body_type,model_year=excluded.model_year,mileage_km=excluded.mileage_km,asking_price_aed=excluded.asking_price_aed,status=excluded.status,source=excluded.source,source_url=excluded.source_url,source_observed_at=excluded.source_observed_at,location=excluded.location,regional_specs=excluded.regional_specs,body_type_source=excluded.body_type_source,updated_at=now()`,[r.stock_number,r.make,r.model,r.body_type,r.model_year,r.mileage_km,r.asking_price_aed,r.status,r.source,r.source_url,r.source_observed_at,r.location,r.regional_specs,r.body_type_source]);
const {rows:saved}=await sql.query('select stock_number from public.market_listings order by stock_number');
await writeFile('evidence/dubai-import.json',JSON.stringify({imported_at:new Date().toISOString(),mode:snapshot.mode,count:saved.length,source_observed_at:snapshot.source_observed_at,stock_numbers:saved.map(v=>v.stock_number)},null,2));
console.log(`Imported ${rows.length} Dubai listing snapshots into Neon (${saved.length} rows in market_listings).`);
