import {readFile} from 'node:fs/promises';
import {neon} from '@neondatabase/serverless';
import {runSync} from '../scripts/sync-listings.mjs';
import {processEnquiry,vehicleLookup} from './enquiry.mjs';
const host='127.0.0.1',port=Number(process.env.PITLANE_APP_PORT||3080);
if(!process.env.DATABASE_URL)throw new Error('Configure DATABASE_URL server environment variable');
const sql=neon(process.env.DATABASE_URL);
// Basic per-IP rate limit for enquiry submissions (best-effort on serverless).
const hits=new Map();
function rateLimited(req){const ip=(req.headers['x-forwarded-for']||'').split(',')[0].trim()||req.socket?.remoteAddress||'unknown';const now=Date.now();const recent=(hits.get(ip)||[]).filter(t=>now-t<60000);recent.push(now);hits.set(ip,recent);if(hits.size>5000)hits.clear();return recent.length>10;}
function reply(res,status,data){res.writeHead(status,{'Content-Type':'application/json','Cache-Control':'no-store'});res.end(JSON.stringify(data));}
export default async function handler(req,res){
 try {
  const url=new URL(req.url,`http://${host}:${port}`);
  const validHost=process.env.VERCEL?req.headers.host?.endsWith('.vercel.app'):[`${host}:${port}`,`localhost:${port}`].includes(req.headers.host);
  if(!validHost)return reply(res,403,{error:'invalid_host'});
  if(req.headers.origin&&![(process.env.VERCEL?'https://':'http://')+req.headers.host].includes(req.headers.origin))return reply(res,403,{error:'invalid_origin'});
  if(req.method==='POST'&&['/api/enquiries','/api/vehicle-lookup'].includes(url.pathname)){
   if(!req.headers['content-type']?.startsWith('application/json'))return reply(res,415,{error:'Use application/json'});
   if(url.pathname==='/api/enquiries'&&rateLimited(req))return reply(res,429,{ok:false,error:'rate_limited',message:'Too many enquiries. Wait a minute and retry.'});
   let raw=typeof req.body==='object'?JSON.stringify(req.body):typeof req.body==='string'?req.body:'';if(!raw)for await(const chunk of req){raw+=chunk;if(Buffer.byteLength(raw)>16000)return reply(res,413,{error:'Enquiry too large'});}
   let body;try{body=JSON.parse(raw)}catch{return reply(res,400,{error:'Invalid JSON'})}
   const result=url.pathname==='/api/vehicle-lookup'?await vehicleLookup(body):await processEnquiry(sql,body);
   return reply(res,result.status,result.data);
  }
  if(req.method==='GET'&&url.pathname==='/api/cars'){
   const rows=await sql.query("select id,stock_number,make,model,body_type,model_year,mileage_km,asking_price_aed::float8 as asking_price_aed,previous_price_aed::float8 as previous_price_aed,status,source,source_url,title,image_url,source_observed_at,first_seen_at,last_seen_at,location,regional_specs,body_type_source,updated_at from public.market_listings where status='active' and asking_price_aed>0 order by last_seen_at desc nulls last, asking_price_aed asc limit 200");
   const synced=rows.reduce((max,r)=>r.last_seen_at&&(!max||r.last_seen_at>max)?r.last_seen_at:max,null);
   return reply(res,200,{cars:rows,mode:'live_sync',synced_at:synced});
  }
  if(req.method==='GET'&&url.pathname==='/api/sync-listings'){
   // Vercel Cron (daily) sends Authorization: Bearer $CRON_SECRET.
   if(!process.env.CRON_SECRET||req.headers.authorization!==`Bearer ${process.env.CRON_SECRET}`)return reply(res,401,{error:'unauthorized'});
   const result=await runSync(process.env.DATABASE_URL,{pages:8});
   return reply(res,200,{ok:true,...result});
  }
  if(req.method==='GET'&&url.pathname==='/api/reports'){
   const rows=await sql.query('select request_id,normalized_preferences,shortlist,priority,reasons,advisor_brief,fetched_at,completed_at from public.enquiry_reports order by completed_at desc limit 50');
   return reply(res,200,{reports:rows});
  }
  const files={'/':['index.html','text/html'],'/app.js':['app.js','text/javascript'],'/style.css':['style.css','text/css']};
  if(req.method==='GET'&&files[url.pathname]){
   const [file,type]=files[url.pathname];res.writeHead(200,{'Content-Type':type+'; charset=utf-8','X-Content-Type-Options':'nosniff','Content-Security-Policy':"default-src 'self'; style-src 'self'; script-src 'self'; base-uri 'none'; frame-ancestors 'none'"});return res.end(await readFile(new URL('./public/'+file,import.meta.url)));
  }
  reply(res,404,{error:'Not found'});
 }catch(error){reply(res,503,{error:error.name==='TimeoutError'?'Request timed out. Retry with the same request ID.':'Service unavailable. Retry shortly.'});}
}

