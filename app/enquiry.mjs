// Native Pitlane enquiry engine. Replicates the former n8n workflow exactly:
// validate/normalize -> claim_enquiry (idempotent lease) -> fetch active
// market listings + available inventory -> filter/rank -> finalize_enquiry.
// n8n is no longer required; N8N_WEBHOOK_URL optionally receives a
// fire-and-forget notification after a report is saved.
const TIMELINES = ['this_week', 'within_30_days', 'within_90_days', 'researching'];
const BODY_TYPES = ['SUV', 'Sedan', 'Coupe', 'Hatchback', 'Pickup', 'Van'];
const text = (value, max) => typeof value === 'string' ? value.trim().replace(/\s+/g, ' ').slice(0, max) : '';

export function validateEnquiry(body) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) body = {};
  const requestId = text(body.request_id, 120);
  const customerName = text(body.customer_name, 120);
  const make = text(body.preferred_make, 80);
  const bodyType = text(body.body_type, 30);
  const notes = text(body.notes, 500);
  const budget = typeof body.budget_aed === 'number' || (typeof body.budget_aed === 'string' && body.budget_aed.trim()) ? Number(body.budget_aed) : NaN;
  const timeline = text(body.purchase_timeline, 30);
  const errors = [];
  if (typeof body.request_id !== 'string' || body.request_id.length > 120) errors.push({field: 'request_id', message: 'Use a string up to 120 characters'});
  if (bodyType && !BODY_TYPES.includes(bodyType)) errors.push({field: 'body_type', message: 'Unsupported body type'});
  if (!requestId) errors.push({field: 'request_id', message: 'Required'});
  if (!customerName) errors.push({field: 'customer_name', message: 'Required'});
  if (!Number.isFinite(budget) || budget <= 0 || budget > 10000000) errors.push({field: 'budget_aed', message: 'Must be between 1 and 10000000'});
  if (!TIMELINES.includes(timeline)) errors.push({field: 'purchase_timeline', message: 'Unsupported timeline'});
  const normalized = {request_id: requestId, customer_name: customerName, preferred_make: make || null,
    body_type: bodyType || null, budget_aed: budget, purchase_timeline: timeline,
    notes: notes || null, currency: 'AED'};
  return {normalized, errors};
}

export function rankVehicles(rows, preferences) {
  const eligible = rows.filter(v => Number(v.asking_price_aed) <= preferences.budget_aed);
  const ranked = eligible.map(vehicle => {
    const makeMatch = preferences.preferred_make && vehicle.make.toLowerCase() === preferences.preferred_make.toLowerCase();
    const bodyMatch = preferences.body_type && vehicle.body_type.toLowerCase() === preferences.body_type.toLowerCase();
    return {...vehicle, match_reasons: [makeMatch ? 'requested make' : 'alternative make',
      bodyMatch ? 'requested body type' : 'alternative body type', 'within budget'],
      _score: (makeMatch ? 2 : 0) + (bodyMatch ? 1 : 0)};
  }).sort((a, b) => b._score - a._score || Number(a.asking_price_aed) - Number(b.asking_price_aed)
    || Number(a.mileage_km) - Number(b.mileage_km) || a.stock_number.localeCompare(b.stock_number))
    .slice(0, 3).map(({_score, ...vehicle}) => vehicle);
  const exact = ranked.some(v => (!preferences.preferred_make || v.make.toLowerCase() === preferences.preferred_make.toLowerCase())
    && (!preferences.body_type || v.body_type.toLowerCase() === preferences.body_type.toLowerCase()));
  const outcome = ranked.length === 0 ? 'no_match' : (exact ? 'exact_match' : 'alternative');
  const priority = preferences.purchase_timeline === 'this_week' || exact ? 'high'
    : preferences.purchase_timeline === 'within_30_days' ? 'medium' : 'low';
  const reasons = ['Live OpenSooq Dubai listings synced daily plus Pitlane inventory; price and availability require seller confirmation.',
    outcome === 'exact_match' ? 'At least one vehicle matches the stated preferences.'
      : outcome === 'alternative' ? 'No exact preference match was available; alternatives stay within budget.'
      : 'No available vehicle is within the stated budget.',
    `Purchase timeline: ${preferences.purchase_timeline}`];
  const advisorBrief = outcome === 'no_match'
    ? 'Clarify whether the buyer can increase the budget or change preferences before follow-up.'
    : `Contact ${preferences.customer_name} with ${ranked.length} advertised Dubai vehicle option${ranked.length === 1 ? '' : 's'} and confirm availability.`;
  return {ranked, outcome, priority, reasons, advisorBrief};
}

async function logError(sql, requestId, error) {
  try {
    await sql.query('insert into public.workflow_errors (workflow, execution_id, correlation_id, error) values ($1,$2,$3,$4)',
      ['pitlane-native-enquiry', null, requestId || null,
       String(error?.message || error || 'unknown error').slice(0, 500)]);
  } catch { /* error logging must never mask the original failure */ }
}

async function notifyN8n(report) {
  const url = process.env.N8N_WEBHOOK_URL;
  if (!url) return;
  try {
    await fetch(url, {method: 'POST',
      headers: {'Content-Type': 'application/json',
        ...(process.env.N8N_WEBHOOK_SECRET ? {'X-Pitlane-Webhook-Secret': process.env.N8N_WEBHOOK_SECRET} : {})},
      body: JSON.stringify({event: 'enquiry_completed', report}),
      signal: AbortSignal.timeout(2000)});
  } catch { /* optional notification: submission already succeeded */ }
}

// Returns {status, data} mirroring the old n8n webhook response contract.
export async function processEnquiry(sql, body) {
  const {normalized, errors} = validateEnquiry(body);
  const correlationId = `${normalized.request_id || 'invalid'}-${Date.now()}`;
  if (errors.length) return {status: 400, data: {ok: false, error: 'validation_failed', fields: errors, correlation_id: correlationId}};
  try {
    const claim = (await sql.query('select public.claim_enquiry($1,$2,$3) as result',
      [normalized.request_id, JSON.stringify(normalized), 90]))[0].result;
    if (claim.status === 'completed') return {status: 200, data: {ok: true, replay: true, report: claim.report}};
    if (claim.status === 'processing') return {status: 202, data: {ok: false, status: 'processing', message: 'A request with this ID is already being processed. Retry shortly.'}};
    if (claim.status === 'conflict') return {status: 409, data: {ok: false, error: 'request_id_conflict', message: 'The request ID was already used with different data.'}};
    if (claim.status !== 'claimed' || !claim.claim_token) throw new Error('Unexpected claim status');

    const fetchedAt = new Date().toISOString();
    const rows = await sql.query(`
      select id,stock_number,make,model,body_type,model_year,mileage_km,
        asking_price_aed::float8 as asking_price_aed,previous_price_aed::float8 as previous_price_aed,
        status,source,source_url,source_observed_at,first_seen_at,last_seen_at,location,regional_specs,body_type_source,updated_at
      from public.market_listings where status='active' and asking_price_aed > 0
      union all
      select id,stock_number,make,model,body_type,model_year,mileage_km,
        asking_price_aed::float8,null,'available','Pitlane inventory',null,updated_at,null,null,'Dubai','GCC Specs','Dealer inventory',updated_at
      from public.inventory where status='available' and asking_price_aed > 0
      limit 1000`);
    if (!Array.isArray(rows) || rows.length >= 1000
      || rows.some(v => !v.id || typeof v.make !== 'string' || typeof v.body_type !== 'string'
        || !Number.isFinite(Number(v.asking_price_aed)) || Number(v.asking_price_aed) <= 0
        || !Number.isFinite(Number(v.mileage_km)))) throw new Error('Inventory data invalid or capped');

    const {ranked, priority, reasons, advisorBrief} = rankVehicles(rows, normalized);
    const report = (await sql.query(
      'select public.finalize_enquiry($1,$2,$3::jsonb,$4::jsonb,$5,$6::jsonb,$7,$8::timestamptz) as body',
      [normalized.request_id, claim.claim_token, JSON.stringify(normalized), JSON.stringify(ranked),
       priority, JSON.stringify(reasons), advisorBrief, fetchedAt]))[0].body;
    await notifyN8n(report);
    return {status: 200, data: {ok: true, replay: false, report}};
  } catch (error) {
    await logError(sql, normalized.request_id, error);
    return {status: 503, data: {ok: false, error: 'upstream_unavailable',
      message: 'The enquiry could not be completed. Retry the same request ID after 90 seconds.'}};
  }
}

// Native NHTSA vPIC lookup (formerly via n8n). Reference data only.
export async function vehicleLookup(body) {
  const make = text(body?.make, 80);
  if (!make) return {status: 400, data: {ok: false, error: 'Provide a make'}};
  try {
    const r = await fetch(`https://vpic.nhtsa.dot.gov/api/vehicles/GetModelsForMake/${encodeURIComponent(make)}?format=json`,
      {signal: AbortSignal.timeout(8000)});
    if (!r.ok) throw new Error(`NHTSA ${r.status}`);
    const data = await r.json();
    const models = [...new Set((data.Results || []).map(m => m.Model_Name).filter(Boolean))].sort();
    return {status: 200, data: {ok: true, make, models, source: 'NHTSA vPIC',
      ...(models.length ? {} : {status: 'no_results'})}};
  } catch {
    return {status: 503, data: {ok: false, error: 'Reference lookup unavailable. You can still build your shortlist.'}};
  }
}
