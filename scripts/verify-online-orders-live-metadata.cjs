// Read-only schema metadata and aggregate admin count; never logs credentials or personal rows.
const fs = require('fs');
const path = require('path');
const root = path.resolve(__dirname, '..');
const platformRoot = path.resolve(root, '../Akiba-Platform');
function env(file) {
  const result = {};
  for (const line of fs.readFileSync(file, 'utf8').split(/\r?\n/)) {
    const match = line.match(/^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)\s*$/);
    if (match) result[match[1]] = match[2].replace(/^(['"])(.*)\1$/, '$2').trim();
  }
  return result;
}
(async () => {
  const sources = [
    ['hub', root+'/packages/hub-page/.env.local'],
    ['admin', root+'/packages/admin-dashboard/.env'],
    ['platform', platformRoot+'/packages/api/.env.local'],
    ['merchant', platformRoot+'/packages/dashboard-merchant/.env.local'],
  ];
  const configs = sources.map(([name,file]) => ({name, config:env(file)}));
  const urls=configs.map(x=>x.config.SUPABASE_URL||x.config.NEXT_PUBLIC_SUPABASE_URL);
  const report={checkedAt:new Date().toISOString(),mode:'read_only_openapi_and_aggregate_counts',configuredProjectsMatch:new Set(urls).size===1,configurationSources:configs.map(x=>x.name),tables:{},rpcs:[],activeSuperAdminCount:null};
  const config=configs[0].config;
  const base=urls[0];
  const headers={apikey:config.SUPABASE_SERVICE_KEY,Authorization:'Bearer '+config.SUPABASE_SERVICE_KEY};
  const response=await fetch(base+'/rest/v1/',{headers,signal:AbortSignal.timeout(20000)});
  report.openapiHttpStatus=response.status;
  if(response.ok){
    const api=await response.json();
    const names=['hub_user_canonicals','hub_user_profiles','partner_users','partners','merchant_locations','issued_vouchers','spend_voucher_templates','miles_ledger','miles_member_balances','partner_subscriptions','subscription_usage_periods','purchase_events','admin_users','notification_event_inbox','notification_event_outbox','notification_type_registry','merchant_notification_log','native_push_deliveries','web_push_jobs','commerce_orders','commerce_products'];
    for(const name of names){const def=api.definitions?.[name];report.tables[name]={exposed:Boolean(api.paths?.['/'+name]),columns:def?Object.keys(def.properties||{}):[]};}
    const expected=['award_purchase_reward_v2','reverse_purchase_reward','check_and_consume_miles_quota','close_subscription_usage_period','purchase_visit_evidence','redeem_kes_voucher_and_award_atomic','ingest_notification_event','claim_notification_event_jobs'];
    report.rpcs=expected.map(name=>({name,exposed:Boolean(api.paths?.['/rpc/'+name]),parameters:Object.keys(api.paths?.['/rpc/'+name]?.post?.parameters?.find(p=>p.in==='body')?.schema?.properties||{})}));
  }
  const count=await fetch(base+'/rest/v1/admin_users?select=id&role=eq.super_admin&is_active=eq.true&limit=0',{headers:{...headers,Prefer:'count=exact'},signal:AbortSignal.timeout(20000)});
  report.adminCountHttpStatus=count.status;
  if(count.ok) report.activeSuperAdminCount=Number(count.headers.get('content-range')?.split('/')[1]);
  fs.mkdirSync(path.join(root,'output/verification/online-orders-phase0'),{recursive:true});
  fs.writeFileSync(path.join(root,'output/verification/online-orders-phase0/live-metadata.json'),JSON.stringify(report,null,2)+'\n');
  console.log(JSON.stringify({configuredProjectsMatch:report.configuredProjectsMatch,openapiHttpStatus:report.openapiHttpStatus,adminCountHttpStatus:report.adminCountHttpStatus,activeSuperAdminCount:report.activeSuperAdminCount,exposedTables:Object.entries(report.tables).filter(([,v])=>v.exposed).map(([k])=>k),unexposedTables:Object.entries(report.tables).filter(([,v])=>!v.exposed).map(([k])=>k)}));
})().catch(error=>{console.error('Metadata check failed:',error.name,error.cause?.code||'request_failed');process.exitCode=1;});
