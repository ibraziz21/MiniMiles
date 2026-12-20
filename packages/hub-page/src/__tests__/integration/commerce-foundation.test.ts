import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { createHmac, randomUUID } from "crypto";
import { readFileSync } from "fs";
import { resolve } from "path";
import pg from "pg";
import { replayAll, REPO_ROOT } from "./helpers/platformReplay";
import { discoveryPageSchema, checkoutPreviewSchema, commerceOrderListSchema, commerceOrderResultSchema, type CommerceOrderView } from "../../../../akiba-app/src/contracts/commerce";
import { getOrderReward, getOrderStatus } from "../../../../akiba-app/src/features/orders/order-status";
import { resolveNotificationRoute } from "../../../../akiba-app/src/push/deep-link";
import { NOTIFICATION_EVENT_PATH } from "@/lib/notifications/eventContract";
import { canonicalRequestString, NOTIFICATION_EVENT_SIGNATURE_HEADERS } from "@/lib/notifications/eventSignature";

const notificationFixture = vi.hoisted(() => ({ rpc: vi.fn(), from: vi.fn(), web: vi.fn(), native: vi.fn(), merchantWeb: vi.fn() }));
vi.mock("@/lib/supabase/admin", () => ({ createAdminClient: () => notificationFixture }));
vi.mock("@/lib/push/vapid", () => ({ vapidConfigured: () => true }));
vi.mock("@/lib/push/expo", () => ({ nativePushConfigured: () => true }));
vi.mock("@/lib/push/adapters/web", () => ({ sendWebPush: notificationFixture.web }));
vi.mock("@/lib/push/adapters/native", () => ({ sendNativePush: notificationFixture.native }));
vi.mock("web-push", () => ({ default: { sendNotification: notificationFixture.merchantWeb } }));
const config={host:process.env.PG_HOST??'127.0.0.1',port:Number(process.env.PG_PORT??5432),user:process.env.PG_USER??'postgres',database:'postgres'};
let pool:pg.Pool;
let merchant:string,buyer:string,actor:string,product:string,location:string,pilotAdmin:string;
function managePilot(type: string, id: string | null, enabled: boolean, admin = pilotAdmin, reason = 'Synthetic pilot fixture') {
  return pool.query('SELECT commerce_manage_pilot($1,$2,$3,$4,$5)', [admin,type,id,enabled,reason]);
}
async function command(kind:string,who:string,name:string,payload:Record<string,unknown>,orderId:string|null=null,key:string=randomUUID(),priv:Record<string,unknown>={}) {
 const {rows}=await pool.query('SELECT commerce_command($1,$2,$3,$4,$5,$6,$7) AS result',[who,kind,name,key,{schemaVersion:1,...payload},orderId,priv]);return rows[0].result;
}
async function create(items=[{productId:product,quantity:1}],instrument='cash') {
 return command('buyer',buyer,'create_request',{expectedVersion:0,merchantId:merchant,locationId:location,items,fulfilment:{method:'pickup'},payment:{timing:'at_handover',instrument}});
}
async function accept(order:any){return command('merchant',actor,'accept_request',{expectedVersion:order.aggregateVersion,quoteRevision:order.quoteRevision,readyDueAt:new Date(Date.now()+3600000).toISOString()},order.id);}
const handoverCredential = { pinCiphertext: 'synthetic-encrypted-handover-envelope', pinDigest: 'a'.repeat(64), pinKeyId: 'fixture' };
async function fulfilmentOrder(method: 'delivery' | 'pickup', instrument: 'cash' | 'mpesa' = 'cash') {
  const productId = randomUUID();
  await pool.query("INSERT INTO commerce_products(id,merchant_id,name,price_minor,publication,on_hand) VALUES($1,$2,'Fulfilment alert fixture',100000,'published',1)", [productId, merchant]);
  const { order } = await command('buyer', buyer, 'create_request', {
    expectedVersion: 0, merchantId: merchant, items: [{ productId, quantity: 1 }],
    ...(method === 'pickup' ? { locationId: location } : {}),
    fulfilment: method === 'pickup' ? { method } : { method, address: 'Synthetic address' },
    payment: { instrument, timing: 'at_handover' },
  });
  const due = new Date(Date.now() + 3600000).toISOString();
  return (await command('merchant', actor, 'accept_request', {
    expectedVersion: order.aggregateVersion, quoteRevision: order.quoteRevision,
    ...(method === 'pickup' ? { readyDueAt: due } : { dispatchDueAt: due }),
  }, order.id)).order;
}
async function startFulfilment(order: {id: string; aggregateVersion: number}, method: 'delivery' | 'pickup') {
  return (await command('merchant', actor, method === 'pickup' ? 'mark_pickup_ready' : 'dispatch', {
    expectedVersion: order.aggregateVersion,
  }, order.id, randomUUID(), handoverCredential)).order;
}
async function buyerQuoteCode(accountId: string) {
  const { rows: [{ result }] } = await pool.query('SELECT commerce_issue_buyer_quote_code($1) AS result', [accountId]);
  return result.code as string;
}
function sendMerchantQuote(code: string, quotedProduct: string, expectedPriceMinor: number, key = randomUUID(), readyDueAt = new Date(Date.now()+3*3600000).toISOString()) {
  return pool.query('SELECT commerce_create_quote_for_code($1,$2,$3,$4) AS result', [actor,merchant,key,{
    schemaVersion:1,expectedVersion:0,buyerCode:code,expectedDeliveryMinor:0,locationId:location,
    items:[{productId:quotedProduct,quantity:1,expectedPriceMinor}],fulfilment:{method:'pickup'},
    payment:{timing:'at_handover',instrument:'cash'},readyDueAt,
  }]);
}
beforeAll(async()=>{
 const replay=await replayAll('online_orders_phase1_test',config);pool=replay.pool;
 expect(replay.report.failures).toEqual([]);expect(replay.report.manifestDrift).toEqual([]);
 await pool.query(readFileSync(resolve(REPO_ROOT,"packages/admin-dashboard/sql/001_admin_users.sql"),"utf8"));
 merchant=randomUUID();buyer=randomUUID();actor=randomUUID();product=randomUUID();
 await pool.query("INSERT INTO partners(id,name,slug,type,status) VALUES($1::uuid,'Commerce','commerce-'||$1::text,'merchant','active')",[merchant]);
 await pool.query("INSERT INTO auth.users(id,email) VALUES($1,$3),($2,$4)",[buyer,actor,`buyer-${buyer}@example.com`,`staff-${actor}@example.com`]);
 await pool.query("INSERT INTO hub_user_canonicals(hub_user_id,canonical_id) SELECT $1,canonical_id FROM identity_links WHERE identity_type='email' AND identity_value=$2 ON CONFLICT DO NOTHING",[buyer,`buyer-${buyer}@example.com`]);
 await pool.query("INSERT INTO partner_users(partner_id,user_id,role,status) VALUES($1,$2,'owner','active')",[merchant,actor]);
 await pool.query("INSERT INTO merchant_terms_acceptances(partner_id,accepting_user_id,terms_version,text_hash,source) SELECT $1,$2,version,text_hash,'merchant_terms_review' FROM merchant_terms_versions ORDER BY version DESC LIMIT 1",[merchant,actor]);
 // Existing subscription flow provisions all entitlement snapshots, not a fake counter table.
 const invoice=(await pool.query("SELECT * FROM create_subscription_invoice($1,'basic','monthly',NULL)",[merchant])).rows[0].invoice_id;
 const attempt=(await pool.query("SELECT * FROM submit_subscription_payment($1,$2,'bank_transfer',$3,500,now(),NULL,NULL)",[invoice,merchant,randomUUID()])).rows[0].attempt_id;
 const admin=randomUUID();await pool.query('SELECT claim_subscription_payment_review($1,$2)',[attempt,admin]);
 const version=(await pool.query('SELECT version FROM subscription_payment_attempts WHERE id=$1',[attempt])).rows[0].version;
 expect((await pool.query('SELECT * FROM confirm_subscription_payment($1,$2,500,$3,$4,false)',[attempt,admin,randomUUID(),version])).rows[0].ok).toBe(true);
 await pool.query("INSERT INTO commerce_settings(merchant_id,enabled,payment_instructions) VALUES($1,true,'{\"till\":\"123456\"}')",[merchant]);
 await pool.query("INSERT INTO commerce_products(id,merchant_id,name,price_minor,publication,on_hand) VALUES($1,$2,'Test product',100000,'published',30)",[product,merchant]);
 location=(await pool.query("INSERT INTO merchant_locations(partner_id,name,address_line_1,city) VALUES($1,'Pickup','Test address','Nairobi') RETURNING id",[merchant])).rows[0].id;
 pilotAdmin=randomUUID();
 await pool.query("INSERT INTO admin_users(id,email,password_hash,name,role) VALUES($1,$2,'fixture','Pilot manager','super_admin')",[pilotAdmin,`pilot-${pilotAdmin}@example.test`]);
 await expect(create()).rejects.toThrow(/ORDERING_UNAVAILABLE/);
 await expect(managePilot('admission',null,true)).rejects.toThrow(/PILOT_COHORT_EMPTY/);
 await expect(managePilot('buyer',buyer,true)).rejects.toThrow(/INVALID_PILOT_CHANGE/);
 await managePilot('merchant',merchant,true);
 await managePilot('admission',null,true);
},60000);
afterAll(async()=>{await pool?.end();});
describe('direct commerce transactional foundation',()=>{
 it('creates server-priced request without a stock hold or payment instructions',async()=>{
  const r=await create();expect(r.order.quote.totalMinor).toBe(100000);expect(r.order.quote.paymentInstructions).toBeUndefined();
  expect((await pool.query('SELECT reserved FROM commerce_products WHERE id=$1',[product])).rows[0].reserved).toBe(0);
 });
 it('projects buyer history and status through the native contract without exposing another buyer’s order', async () => {
   const request = (await create()).order;
   const detail = async (id: string, actorId = buyer) => {
     const result = await pool.query("SELECT commerce_order_view($1,$2,'buyer') AS order", [id, actorId]);
     return commerceOrderResultSchema.parse({ schemaVersion: 1, order: result.rows[0].order }).order;
   };
   const pending = await detail(request.id);
   expect(getOrderReward(pending)).toEqual({ label: 'Estimate available when terms are agreed' });
   const responseDue = Date.parse(pending.deadlines.merchantResponse!);
   expect(getOrderStatus(pending, responseDue - 1).title).toBe('Waiting for the merchant');
   expect(getOrderStatus(pending, responseDue).title).toBe('Merchant response overdue');
   await pool.query("UPDATE commerce_orders SET response_due_at=now()-interval '1 minute' WHERE id=$1", [request.id]);
   await pool.query('SELECT commerce_process_deadline($1)', [request.id]);
   expect(getOrderStatus(await detail(request.id), Date.now()).title).toBe('Order expired');
   await expect(detail(request.id, actor)).rejects.toThrow(/ACTION_NOT_ALLOWED/);

   const accepted = (await accept((await create(undefined, 'mpesa')).order)).order;
   await command('buyer', buyer, 'submit_reference', {
     expectedVersion: accepted.aggregateVersion, quoteRevision: accepted.quoteRevision, reference: 'DELAY00001',
   }, accepted.id);
   const awaitingPayment = await detail(accepted.id);
   const reviewDue = Date.parse(awaitingPayment.deadlines.review!);
   expect(getOrderStatus(awaitingPayment, reviewDue - 1).title).toBe('Payment under review');
   expect(getOrderStatus(awaitingPayment, reviewDue)).toMatchObject({ title: 'Payment review delayed', tone: 'attention' });
   expect(getOrderReward(awaitingPayment).label).not.toBe('Credited');
   expect(JSON.stringify(awaitingPayment)).not.toContain('DELAY00001');

   const list = async (actorId: string, cursor: string | null = null) => {
     const result = await pool.query('SELECT commerce_list_buyer_orders($1,$2,1) AS page', [actorId, cursor]);
     return commerceOrderListSchema.parse(result.rows[0].page);
   };
   const page = await list(buyer);
   expect(page.orders.map(order => order.id)).toEqual([accepted.id]);
   expect(page.nextCursor).toBe(accepted.id);
   expect((await list(buyer, page.nextCursor)).orders.map(order => order.id)).toEqual([request.id]);
   expect(await list(actor, page.nextCursor)).toEqual({ schemaVersion: 1, nextCursor: null, orders: [] });
 });
 it('replays a request exactly and rejects changed content under the same key',async()=>{
  const key=randomUUID();const payload={expectedVersion:0,merchantId:merchant,locationId:location,items:[{productId:product,quantity:1}],fulfilment:{method:'pickup'},payment:{timing:'at_handover',instrument:'cash'}};
  const a=await command('buyer',buyer,'create_request',payload,null,key);const b=await command('buyer',buyer,'create_request',payload,null,key);expect(b.order.id).toBe(a.order.id);expect(b.idempotent).toBe(true);
  await expect(command('buyer',buyer,'create_request',{...payload,items:[{productId:product,quantity:2}]},null,key)).rejects.toThrow(/IDEMPOTENCY_CONFLICT/);
 });
 it('reserves atomically on acceptance and denies stale or unauthorized transitions',async()=>{
  const first=(await create(undefined,'mpesa')).order;const accepted=(await accept(first)).order;expect(accepted.agreement).toBe('agreed');
  expect(accepted.quote.paymentInstructions.till).toBe('123456');
  await expect(accept(first)).rejects.toThrow(/STALE_VERSION/);
  await expect(command('buyer',actor,'cancel',{expectedVersion:accepted.aggregateVersion},accepted.id)).rejects.toThrow(/ACTION_NOT_ALLOWED/);
  await command('buyer',buyer,'cancel',{expectedVersion:accepted.aggregateVersion},accepted.id);
 });
 it('serializes competing acceptances for the final unit without partial holds',async()=>{
  const id=randomUUID();await pool.query("INSERT INTO commerce_products(id,merchant_id,name,price_minor,publication,on_hand) VALUES($1,$2,'Last unit',50000,'published',1)",[id,merchant]);
  const a=(await create([{productId:id,quantity:1}])).order,b=(await create([{productId:id,quantity:1}])).order;
  const results=await Promise.allSettled([accept(a),accept(b)]);expect(results.filter(r=>r.status==='fulfilled')).toHaveLength(1);
  expect(results.filter(r=>r.status==='rejected').map(r=>(r as PromiseRejectedResult).reason.message)).toEqual([expect.stringContaining('STOCK_CONFLICT')]);
  expect((await pool.query('SELECT reserved,on_hand FROM commerce_products WHERE id=$1',[id])).rows[0]).toEqual({reserved:1,on_hand:1});
 });
 it('allows two counterproposals and rejects a third without releasing held stock',async()=>{
  let o=(await create()).order;
  for(let n=0;n<2;n++){o=(await command('merchant',actor,'revise_quote',{expectedVersion:o.aggregateVersion,baseQuoteRevision:o.quoteRevision,changes:{deliveryMinor:0,readyDueAt:new Date(Date.now()+10800000).toISOString()},reason:'Updated terms'},o.id)).order;}
  await expect(command('merchant',actor,'revise_quote',{expectedVersion:o.aggregateVersion,baseQuoteRevision:o.quoteRevision,changes:{deliveryMinor:0},reason:'Third revision'},o.id)).rejects.toThrow(/REVISION_LIMIT_REACHED/);
  expect(o.merchantRevisionCount).toBe(2);
 });
 it('stores handover separately from cash acknowledgement and completes once',async()=>{
  let o=(await accept((await create()).order)).order;
  o=(await command('merchant',actor,'mark_pickup_ready',{expectedVersion:o.aggregateVersion},o.id,randomUUID(),{pinCiphertext:'test-only-encrypted-envelope-00000000',pinDigest:'a'.repeat(64),pinKeyId:'test'})).order;
  o=(await command('buyer',buyer,'confirm_receipt',{expectedVersion:o.aggregateVersion},o.id)).order;
  expect(o.completedAt).toBeNull();expect(o.payment).toBe('not_submitted');expect(o.receiptConfirmedAt).not.toBeNull();
  o=(await command('merchant',actor,'acknowledge_cash',{expectedVersion:o.aggregateVersion,collectedMinor:100000},o.id)).order;
  expect(o.completedAt).not.toBeNull();expect(o.reward).toBe('credited');
  expect((await pool.query("SELECT count(*)::int AS n FROM commerce_accounting_effects WHERE order_id=$1 AND effect='award'",[o.id])).rows[0].n).toBe(1);
 });
 it('persists wrong PIN attempts and locks after five distinct guesses',async()=>{
  let o=(await accept((await create()).order)).order;
  o=(await command('merchant',actor,'mark_pickup_ready',{expectedVersion:o.aggregateVersion},o.id,randomUUID(),{pinCiphertext:'test-only-encrypted-envelope-00000000',pinDigest:'a'.repeat(64),pinKeyId:'test'})).order;
  for(let n=0;n<5;n++){expect((await command('merchant',actor,'redeem_pin',{expectedVersion:o.aggregateVersion,pin:'0000'},o.id,randomUUID(),{pinDigest:'b'.repeat(64)})).error.code).toBe('INVALID_PIN');}
  await expect(command('merchant',actor,'redeem_pin',{expectedVersion:o.aggregateVersion,pin:'1234'},o.id,randomUUID(),{pinDigest:'a'.repeat(64)})).rejects.toThrow(/PIN_LOCKED/);
  const { rows: [state] } = await pool.query("SELECT commerce_order_view($1,$2,'merchant') AS staff,commerce_buyer_pin($1,$3) AS pin", [o.id, actor, buyer]);
  expect(state.staff.allowedActions).not.toContain('redeem_pin');
  expect(state.pin).toBeNull();
  const confirmed = (await command('buyer', buyer, 'confirm_receipt', { expectedVersion: o.aggregateVersion }, o.id)).order;
  expect(confirmed).toMatchObject({ fulfilment: 'handed_over', completedAt: null });
 });
 it('keeps the pickup PIN private and records a single handover when buyer and merchant confirm together', async () => {
  const id = randomUUID();
  await pool.query("INSERT INTO commerce_products(id,merchant_id,name,price_minor,publication,on_hand) VALUES($1,$2,'Pickup fixture',100000,'published',1)", [id,merchant]);
  const accepted = (await accept((await create([{productId:id,quantity:1}])).order)).order;
  const credential = {pinCiphertext:'test-only-encrypted-envelope-00000000',pinDigest:'a'.repeat(64),pinKeyId:'test'};
  const ready = (await command('merchant', actor, 'mark_pickup_ready', { expectedVersion: accepted.aggregateVersion }, accepted.id, randomUUID(), credential)).order;
  expect(ready.pickupLocation).toEqual(expect.objectContaining({ name: expect.any(String) }));
  expect(ready.allowedActions).toContain('redeem_pin');
  expect(ready.deadlines).toMatchObject({ collection: expect.any(String), completion: null });
  expect(JSON.stringify(ready)).not.toContain(credential.pinCiphertext);
  const { rows: [reads] } = await pool.query('SELECT commerce_buyer_pin($1,$2) AS buyer,commerce_buyer_pin($1,$3) AS staff', [ready.id, buyer, actor]);
  expect(reads).toEqual({ buyer: { ciphertext: credential.pinCiphertext, key_id: 'test' }, staff: null });
  const buyerKey = randomUUID();
  const merchantKey = randomUUID();
  const attempts = [
    () => command('buyer', buyer, 'confirm_receipt', { expectedVersion: ready.aggregateVersion }, ready.id, buyerKey),
    () => command('merchant', actor, 'redeem_pin', { expectedVersion: ready.aggregateVersion, pin: '1234' }, ready.id, merchantKey, credential),
  ];
  const race = await Promise.allSettled(attempts.map((run) => run()));
  expect(race.filter((result) => result.status === 'fulfilled')).toHaveLength(1);
  const winner = race.findIndex((result) => result.status === 'fulfilled');
  const confirmed = (race[winner] as PromiseFulfilledResult<{order: {aggregateVersion: number}}>).value.order;
  expect(confirmed).toMatchObject({ fulfilment: 'handed_over', completedAt: null });
  const paid = (await command('merchant', actor, 'acknowledge_cash', { expectedVersion: confirmed.aggregateVersion, collectedMinor: ready.quote.totalMinor }, ready.id)).order;
  expect(paid).toMatchObject({ completedAt: expect.any(String), reward: 'credited' });
  expect(await attempts[winner]()).toMatchObject({ idempotent: true });
  const { rows: [event] } = await pool.query("SELECT count(*)::int AS count FROM commerce_events WHERE order_id=$1 AND event_type IN ('commerce.confirm_receipt','commerce.redeem_pin')", [ready.id]);
  expect(event.count).toBe(1);
  const { rows: [after] } = await pool.query('SELECT commerce_buyer_pin($1,$2) AS pin', [ready.id, buyer]);
  expect(after.pin).toBeNull();
 });
 it('keeps receipt and the PIN closed after delivery completes by timeout', async () => {
  const id = randomUUID();
  await pool.query("INSERT INTO commerce_products(id,merchant_id,name,price_minor,publication,on_hand) VALUES($1,$2,'Delivery fixture',100000,'published',1)", [id,merchant]);
  const requested = (await command('buyer',buyer,'create_request',{expectedVersion:0,merchantId:merchant,items:[{productId:id,quantity:1}],
    fulfilment:{method:'delivery',address:'Test address'},payment:{timing:'at_handover',instrument:'cash'}})).order;
  const accepted = (await command('merchant',actor,'accept_request',{expectedVersion:requested.aggregateVersion,quoteRevision:requested.quoteRevision,
    dispatchDueAt:new Date(Date.now()+3600000).toISOString()},requested.id)).order;
  const credential = {pinCiphertext:'test-only-encrypted-envelope-00000000',pinDigest:'a'.repeat(64),pinKeyId:'test'};
  const dispatched = (await command('merchant',actor,'dispatch',{expectedVersion:accepted.aggregateVersion},accepted.id,randomUUID(),credential)).order;
  const paid = (await command('merchant',actor,'acknowledge_cash',{expectedVersion:dispatched.aggregateVersion,collectedMinor:dispatched.quote.totalMinor},dispatched.id)).order;
  await pool.query("UPDATE commerce_orders SET completion_due_at=now()-interval '1 minute',completion_warned_at=now()-interval '1 day' WHERE id=$1", [paid.id]);
  await pool.query('SELECT commerce_process_deadline($1)', [paid.id]);
  const { rows: [result] } = await pool.query("SELECT commerce_order_view($1,$2,'buyer') AS buyer,commerce_order_view($1,$3,'merchant') AS staff,commerce_buyer_pin($1,$2) AS pin", [paid.id,buyer,actor]);
  expect(result.buyer).toMatchObject({ completionMethod: 'delivery_timeout', receiptConfirmedAt: null });
  expect(result.buyer.allowedActions).not.toContain('confirm_receipt');
  expect(result.buyer.allowedActions).toContain('open_issue');
  expect(result.staff.allowedActions).not.toContain('redeem_pin');
  expect(result.pin).toBeNull();
  await expect(command('buyer',buyer,'confirm_receipt',{expectedVersion:result.buyer.aggregateVersion},paid.id)).rejects.toThrow(/ACTION_NOT_ALLOWED/);
  await expect(command('merchant',actor,'redeem_pin',{expectedVersion:result.staff.aggregateVersion,pin:'1234'},paid.id,randomUUID(),credential)).rejects.toThrow(/ACTION_NOT_ALLOWED/);
 });
 it('uniquely owns normalized payment references across orders',async()=>{
  let a=(await accept((await create(undefined,'mpesa')).order)).order,b=(await accept((await create(undefined,'mpesa')).order)).order;
  a=(await command('buyer',buyer,'submit_reference',{expectedVersion:a.aggregateVersion,quoteRevision:a.quoteRevision,reference:' abc1234567 '},a.id)).order;
  await expect(command('buyer',buyer,'submit_reference',{expectedVersion:b.aggregateVersion,quoteRevision:b.quoteRevision,reference:'ABC1234567'},b.id)).rejects.toThrow(/REFERENCE_ALREADY_USED/);
  await expect(command('buyer',buyer,'cancel',{expectedVersion:a.aggregateVersion},a.id)).rejects.toThrow(/PAYMENT_REVIEW_REQUIRED/);
 });
 it('charges completion against the merchant quota once, records online proof and reverses a confirmed refund',async()=>{
  const admin=randomUUID();
  await pool.query("INSERT INTO admin_users(id,email,password_hash,role) VALUES($1,$2,'fixture','super_admin')",[admin,`admin-${admin}@example.com`]);
  let o=(await accept((await create()).order)).order;
  await pool.query("UPDATE partner_subscriptions SET miles_issued_current_period=monthly_miles_quota WHERE partner_id=$1 AND status='active'",[merchant]);
  o=(await command('merchant',actor,'mark_pickup_ready',{expectedVersion:o.aggregateVersion},o.id,randomUUID(),{pinCiphertext:'test-only-encrypted-envelope-00000000',pinDigest:'a'.repeat(64),pinKeyId:'test'})).order;
  o=(await command('merchant',actor,'acknowledge_cash',{expectedVersion:o.aggregateVersion,collectedMinor:100000},o.id)).order;
  o=(await command('buyer',buyer,'confirm_receipt',{expectedVersion:o.aggregateVersion},o.id)).order;
  expect(getOrderReward(commerceOrderResultSchema.parse({ schemaVersion: 1, order: o }).order)).toEqual({ label: 'Credited', amount: o.estimatedMiles });
  const run=()=>pool.query('SELECT commerce_process_accounting($1) AS processed',[o.id]);
  expect((await run()).rows[0].processed).toBe(false);
  const {rows:[purchase]}=await pool.query("SELECT p.*,purchase_visit_evidence(p.id,$2,$3)->>'channel' AS evidence FROM commerce_orders o JOIN purchase_events p ON p.id=o.purchase_event_id WHERE o.id=$1",[o.id,buyer,merchant]);
  expect(purchase.overage_miles_charged).toBeGreaterThan(0);expect(purchase.evidence).toBe('online');
  expect((await pool.query("SELECT count(*)::int AS count FROM miles_ledger WHERE direction='credit' AND source_type='purchase' AND source_id=$1", [purchase.id])).rows[0].count).toBe(1);
  o=(await pool.query("SELECT commerce_order_view($1,$2,'buyer') AS view",[o.id,buyer])).rows[0].view;
  expect(getOrderReward(commerceOrderResultSchema.parse({ schemaVersion: 1, order: o }).order)).toEqual({ label: 'Credited', amount: o.rewardMiles });
  o=(await command('buyer',buyer,'open_issue',{expectedVersion:o.aggregateVersion,type:'item_problem',reason:'Item damaged'},o.id)).order;
  const issueId=(await pool.query("SELECT id FROM commerce_issues WHERE order_id=$1",[o.id])).rows[0].id;
  const appeal={expectedVersion:o.aggregateVersion,issueId,outcome:'cancellation_refund_pending',reason:'Refund agreed',accountingOutcome:{reward:'hold',restoreVoucher:false}};
  await expect(command('admin',actor,'decide_appeal',appeal,o.id)).rejects.toThrow(/ACTION_NOT_ALLOWED/);
  o=(await command('admin',admin,'decide_appeal',appeal,o.id)).order;
  o=(await command('merchant',actor,'record_refund',{expectedVersion:o.aggregateVersion,issueId,reference:'REF-1',refundedMinor:100000,sentAt:new Date().toISOString()},o.id)).order;
  expect(o.refund).toBe('reported_sent');expect((await run()).rows[0].processed).toBe(false);
  expect(getOrderStatus(commerceOrderResultSchema.parse({ schemaVersion: 1, order: o }).order, Date.now()).title).toBe('Refund reported');
  const refundReportId=(await pool.query('SELECT id FROM commerce_refund_reports WHERE order_id=$1',[o.id])).rows[0].id;
  o=(await command('buyer',buyer,'confirm_refund',{expectedVersion:o.aggregateVersion,issueId,refundReportId},o.id)).order;
  expect(o.refund).toBe('confirmed');expect((await run()).rows[0].processed).toBe(true);expect((await run()).rows[0].processed).toBe(false);
  const reversed = (await pool.query("SELECT commerce_order_view($1,$2,'buyer') AS view", [o.id, buyer])).rows[0].view;
  const buyerView = commerceOrderResultSchema.parse({ schemaVersion: 1, order: reversed }).order;
  expect(getOrderStatus(buyerView, Date.now()).title).toBe('Refund confirmed');
  expect(getOrderReward(buyerView)).toEqual({ label: 'Reversed' });
  expect((await pool.query('SELECT refund_status,net_miles_awarded FROM purchase_events WHERE id=$1',[purchase.id])).rows[0]).toEqual({refund_status:'full',net_miles_awarded:0});
 });
 it('expires an unanswered request and deduplicates overdue payment follow-up without cancelling the order',async()=>{
  const pending=(await create()).order;
  await pool.query("UPDATE commerce_orders SET response_due_at=now()-interval '1 second' WHERE id=$1",[pending.id]);
  const process=(id:string)=>pool.query('SELECT commerce_process_deadline($1)',[id]);
  await process(pending.id);await process(pending.id);
  const expired=(await pool.query('SELECT agreement FROM commerce_orders WHERE id=$1',[pending.id])).rows[0];
  expect(expired.agreement).toBe('expired');
  let claimed=(await accept((await create(undefined,'mpesa')).order)).order;
  claimed=(await command('buyer',buyer,'submit_reference',{expectedVersion:claimed.aggregateVersion,quoteRevision:claimed.quoteRevision,reference:'OVERDUE001'},claimed.id)).order;
  await pool.query("UPDATE commerce_orders SET review_due_at=now()-interval '1 second' WHERE id=$1",[claimed.id]);
  await process(claimed.id);await process(claimed.id);
  expect((await pool.query('SELECT agreement,payment FROM commerce_orders WHERE id=$1',[claimed.id])).rows[0]).toEqual({agreement:'agreed',payment:'submitted'});
  expect((await pool.query("SELECT count(*)::int AS n FROM commerce_notification_jobs j JOIN commerce_events e ON e.id=j.event_id WHERE e.order_id=ANY($1::uuid[]) AND j.audience='admin'",[[pending.id,claimed.id]])).rows[0].n).toBe(2);
 });
 it('blocks a till presentation and redemption while held, then redeems without awarding Miles',async()=>{
  const templateId=randomUUID(), voucherId=randomUUID();
  await pool.query("INSERT INTO spend_voucher_templates(id,partner_id,title,voucher_type,discount_kes,lifecycle_state,active,online_eligible,global_cap) VALUES($1,$2,'Commerce voucher','fixed_off',150,'published',true,true,5)",[templateId,merchant]);
  const tokenHash='f'.repeat(64);
  await pool.query("INSERT INTO issued_vouchers(id,hub_user_id,merchant_id,voucher_template_id,code,status,redemption_token_hash,redemption_token_expires_at) VALUES($1,$2,$3,$4,$1::uuid::text,'issued',$5,now()+interval '1 hour')",[voucherId,buyer,merchant,templateId,tokenHash]);
  let o=(await command('buyer',buyer,'create_request',{expectedVersion:0,merchantId:merchant,locationId:location,items:[{productId:product,quantity:1}],fulfilment:{method:'pickup'},payment:{timing:'at_handover',instrument:'cash'},voucherId})).order;
  expect(o.quote.discountMinor).toBe(15000);
  expect((await pool.query('SELECT * FROM inspect_kes_voucher_presentation($1,$2)',[tokenHash,merchant])).rowCount).toBe(0);
  await expect(pool.query("UPDATE issued_vouchers SET status='redeemed' WHERE id=$1",[voucherId])).rejects.toThrow(/VOUCHER_RESERVED_FOR_ORDER/);
  await expect(pool.query("INSERT INTO voucher_redemptions(issued_voucher_id,hub_user_id,merchant_id,redemption_channel) VALUES($1,$2,$3,'merchant_scan')",[voucherId,buyer,merchant])).rejects.toThrow(/VOUCHER_RESERVED_FOR_ORDER/);
  o=(await accept(o)).order;
  o=(await command('merchant',actor,'mark_pickup_ready',{expectedVersion:o.aggregateVersion},o.id,randomUUID(),{pinCiphertext:'test-only-encrypted-envelope-00000000',pinDigest:'a'.repeat(64),pinKeyId:'test'})).order;
  o=(await command('merchant',actor,'acknowledge_cash',{expectedVersion:o.aggregateVersion,collectedMinor:85000},o.id)).order;
  expect(o.completedAt).toBeNull();
  expect((await pool.query('SELECT redemption_channel,miles_awarded,purchase_event_id FROM voucher_redemptions WHERE issued_voucher_id=$1',[voucherId])).rows[0]).toEqual({redemption_channel:'online_order',miles_awarded:0,purchase_event_id:null});
  const admin=randomUUID();
  await pool.query("INSERT INTO admin_users(id,email,password_hash,role) VALUES($1,$2,'fixture','super_admin')",[admin,`admin-${admin}@example.com`]);
  o=(await command('buyer',buyer,'request_cancellation',{expectedVersion:o.aggregateVersion,reason:'Cannot collect'},o.id)).order;
  const issueId=(await pool.query("SELECT id FROM commerce_issues WHERE order_id=$1",[o.id])).rows[0].id;
  o=(await command('admin',admin,'decide_appeal',{expectedVersion:o.aggregateVersion,issueId,outcome:'cancellation_refund_pending',reason:'Refund agreed',accountingOutcome:{reward:'hold',restoreVoucher:false}},o.id)).order;
  o=(await command('merchant',actor,'record_refund',{expectedVersion:o.aggregateVersion,issueId,reference:'VOUCHER-REFUND-1',refundedMinor:85000,sentAt:new Date().toISOString()},o.id)).order;
  const refundReportId=(await pool.query('SELECT id FROM commerce_refund_reports WHERE order_id=$1',[o.id])).rows[0].id;
  const key=randomUUID(), confirm={expectedVersion:o.aggregateVersion,issueId,refundReportId};
  await command('buyer',buyer,'confirm_refund',confirm,o.id,key);
  expect((await command('buyer',buyer,'confirm_refund',confirm,o.id,key)).idempotent).toBe(true);
  expect((await pool.query("SELECT status,count(*)::int AS n FROM issued_vouchers WHERE voucher_template_id=$1 GROUP BY status ORDER BY status",[templateId])).rows).toEqual([{status:'issued',n:1},{status:'void',n:1}]);
  expect((await pool.query('SELECT state,restored_voucher_id IS NOT NULL AS linked FROM commerce_voucher_reservations WHERE voucher_id=$1',[voucherId])).rows[0]).toEqual({state:'restored',linked:true});
 });
 it('keeps a payment claim out of unpaid expiry and holds timeout completion during an issue',async()=>{
  let o=(await command('buyer',buyer,'create_request',{expectedVersion:0,merchantId:merchant,items:[{productId:product,quantity:1}],fulfilment:{method:'delivery',address:'Test address'},payment:{timing:'prepaid',instrument:'mpesa'}})).order;
  o=(await command('merchant',actor,'accept_request',{expectedVersion:o.aggregateVersion,quoteRevision:o.quoteRevision,dispatchDueAt:new Date(Date.now()+3600000).toISOString()},o.id)).order;
  o=(await command('buyer',buyer,'submit_reference',{expectedVersion:o.aggregateVersion,quoteRevision:o.quoteRevision,reference:'DEADLINE01'},o.id)).order;
  await pool.query("UPDATE commerce_orders SET payment_due_at=now()-interval '1 minute' WHERE id=$1",[o.id]);
  await pool.query('SELECT commerce_process_deadline($1)',[o.id]);
  expect((await pool.query('SELECT agreement FROM commerce_orders WHERE id=$1',[o.id])).rows[0].agreement).toBe('agreed');
  const submissionId=(await pool.query('SELECT id FROM commerce_payment_submissions WHERE order_id=$1',[o.id])).rows[0].id;
  o=(await command('merchant',actor,'review_payment',{expectedVersion:o.aggregateVersion,submissionId,decision:'acknowledge',confirmedMinor:o.quote.totalMinor},o.id)).order;
  o=(await command('merchant',actor,'dispatch',{expectedVersion:o.aggregateVersion},o.id,randomUUID(),{pinCiphertext:'test-only-encrypted-envelope-00000000',pinDigest:'a'.repeat(64),pinKeyId:'test'})).order;
  await pool.query("UPDATE commerce_orders SET completion_due_at=now()-interval '1 minute',completion_warned_at=now()-interval '1 day' WHERE id=$1",[o.id]);
  o=(await command('buyer',buyer,'open_issue',{expectedVersion:o.aggregateVersion,type:'non_delivery',reason:'Item did not arrive'},o.id)).order;
  await pool.query('SELECT commerce_process_deadline($1)',[o.id]);
  const {rows:[row]}=await pool.query('SELECT completed_at,receipt_confirmed_at,reward FROM commerce_orders WHERE id=$1',[o.id]);
  expect(row).toEqual({completed_at:null,receipt_confirmed_at:null,reward:'held'});
 });
 it('denies PUBLIC, anon and authenticated domain writes and function execution',async()=>{
  const {rows}=await pool.query("SELECT has_function_privilege('anon','commerce_command(uuid,text,text,uuid,jsonb,uuid,jsonb)','execute') AS execute,has_table_privilege('authenticated','commerce_orders','insert') AS write");expect(rows[0]).toEqual({execute:false,write:false});
 });
});

describe('overdue payment review simulation', () => {
  it('routes one missed 30-minute deadline to a merchant and admin test inbox, including after a retry', async () => {
    const recipientAdmin = randomUUID();
    const disabledAdmin = randomUUID();
    const viewer = randomUUID();
    const otherMerchant = randomUUID();
    const otherOwner = randomUUID();
    await pool.query(`
      INSERT INTO admin_users(id,email,password_hash,role,is_active) VALUES
        ($1,'simulation-approval@example.com','fixture','super_admin',true),
        ($2,'simulation-disabled@example.com','fixture','super_admin',false)
    `, [recipientAdmin, disabledAdmin]);
    await pool.query(`
      INSERT INTO auth.users(id,email) VALUES
        ($1,'simulation-viewer@example.com'),($2,'simulation-other-owner@example.com')
    `, [viewer, otherOwner]);
    await pool.query(`
      INSERT INTO partners(id,name,slug,type,status)
      VALUES ($1,'Simulation other shop','simulation-other-shop','merchant','active')
    `, [otherMerchant]);
    await pool.query(`
      INSERT INTO partner_users(partner_id,user_id,role,status) VALUES
        ($1,$2,'viewer','active'),($3,$4,'owner','active')
    `, [merchant, viewer, otherMerchant, otherOwner]);

    const accepted = (await accept((await create(undefined, 'mpesa')).order)).order;
    const submitted = (await command('buyer', buyer, 'submit_reference', {
      expectedVersion: accepted.aggregateVersion,
      quoteRevision: accepted.quoteRevision,
      reference: 'SIMULATE01',
    }, accepted.id)).order;
    const { rows: [reviewWindow] } = await pool.query(`
      SELECT extract(epoch FROM o.review_due_at - s.created_at)::int AS seconds
      FROM commerce_orders o JOIN commerce_payment_submissions s ON s.order_id=o.id
      WHERE o.id=$1
    `, [submitted.id]);
    expect(reviewWindow.seconds).toBe(30 * 60);

    const checkDeadline = async () => {
      const { rows: [row] } = await pool.query('SELECT commerce_process_deadline($1) AS changed', [submitted.id]);
      return row.changed;
    };
    expect(await checkDeadline()).toBe(false);
    await pool.query(`
      UPDATE commerce_orders SET review_due_at=now()-interval '1 second' WHERE id=$1
    `, [submitted.id]);

    const workerResults = await Promise.all([checkDeadline(), checkDeadline()]);
    expect(workerResults.filter(Boolean)).toHaveLength(1);
    expect(await checkDeadline()).toBe(false);

    type AlertJob = { job_id: string; audience: 'merchant' | 'admin'; recipient_id: string;
      incident_id: string; order_reference: string; due_at: string };
    // Simulation adapter reads real durable jobs and applies the planned role
    // routing. The only destination is this test's in-memory inbox.
    const readSimulatedJobs = async () => (await pool.query<AlertJob>(`
      WITH overdue AS (
        SELECT j.id AS job_id,j.audience,o.merchant_id,o.reference AS order_reference,
          e.data->>'incidentId' AS incident_id,e.data->>'dueAt' AS due_at
        FROM commerce_notification_jobs j
        JOIN commerce_events e ON e.id=j.event_id
        JOIN commerce_orders o ON o.id=e.order_id
        WHERE o.id=$1 AND e.event_type='commerce.payment_review_overdue' AND j.state='pending'
      )
      SELECT q.job_id,q.audience,member.user_id AS recipient_id,q.incident_id,q.order_reference,q.due_at
      FROM overdue q JOIN partner_users member ON member.partner_id=q.merchant_id
      WHERE q.audience='merchant' AND member.status='active' AND member.role IN ('owner','admin')
      UNION ALL
      SELECT q.job_id,q.audience,admin.id AS recipient_id,q.incident_id,q.order_reference,q.due_at
      FROM overdue q CROSS JOIN admin_users admin
      WHERE q.audience='admin' AND admin.is_active AND admin.role='super_admin'
        AND admin.id=ANY($2::uuid[])
    `, [submitted.id, [recipientAdmin, disabledAdmin]])).rows;

    const queue = await readSimulatedJobs();
    expect(queue).toHaveLength(2);
    expect(queue.filter(job => job.audience === 'merchant').map(job => job.recipient_id)).toEqual([actor]);
    expect(queue.filter(job => job.audience === 'admin').map(job => job.recipient_id)).toContain(recipientAdmin);
    expect(queue.map(job => job.recipient_id)).not.toContain(disabledAdmin);
    expect(queue.map(job => job.recipient_id)).not.toContain(viewer);
    expect(queue.map(job => job.recipient_id)).not.toContain(otherOwner);

    const inbox = new Map<string, { audience: string; title: string; reference: string; dueAt: string; incidentId: string }>();
    const deliverToTestInbox = (jobs: AlertJob[]) => {
      for (const job of jobs) {
        const deliveryKey = `${job.job_id}:${job.recipient_id}`;
        if (inbox.has(deliveryKey)) continue;
        inbox.set(deliveryKey, {
          audience: job.audience,
          title: job.audience === 'merchant' ? 'Payment review overdue' : 'Merchant follow-up needed',
          reference: job.order_reference,
          dueAt: job.due_at,
          incidentId: job.incident_id,
        });
      }
    };
    deliverToTestInbox(queue);
    // Model a lost acknowledgement by replaying the pending jobs.
    const firstDeliveryCount = inbox.size;
    deliverToTestInbox(await readSimulatedJobs());
    expect(firstDeliveryCount).toBe(2);
    expect(inbox.size).toBe(firstDeliveryCount);
    expect(JSON.stringify([...inbox.values()])).not.toContain('SIMULATE01');

    const { rows: incidents } = await pool.query(`
      SELECT i.id,i.state,i.priority,o.reference,o.agreement,o.payment
      FROM commerce_incidents i JOIN commerce_orders o ON o.id=i.order_id
      WHERE i.order_id=$1 AND i.trigger='payment_review_overdue'
    `, [submitted.id]);
    expect(incidents).toEqual([{
      id: queue[0].incident_id, state: 'open', priority: 2,
      reference: submitted.reference, agreement: 'agreed', payment: 'submitted',
    }]);
    const { rows: [{ view }] } = await pool.query(`
      SELECT commerce_order_view($1,$2,'merchant') AS view
    `, [submitted.id, actor]);
    expect(view.allowedActions).toContain('review_payment');

    await Promise.all([
      pool.query('SELECT commerce_dispatch_staff_alerts(100)'),
      pool.query('SELECT commerce_dispatch_staff_alerts(100)'),
    ]);
    await pool.query('SELECT commerce_dispatch_staff_alerts(100)');
    const { rows: merchantAlerts } = await pool.query(`
      SELECT title,incident_id FROM commerce_list_staff_alerts('merchant',$1,$2) WHERE order_id=$3
    `, [actor, merchant, submitted.id]);
    const { rows: adminAlerts } = await pool.query(`
      SELECT title,incident_id FROM commerce_list_staff_alerts('admin',$1) WHERE order_id=$2
    `, [recipientAdmin, submitted.id]);
    expect(merchantAlerts).toEqual([{ title: 'Payment review overdue', incident_id: incidents[0].id }]);
    expect(adminAlerts).toEqual([{ title: 'Merchant follow-up needed', incident_id: incidents[0].id }]);
    await expect(pool.query("SELECT * FROM commerce_list_staff_alerts('merchant',$1,$2)", [otherOwner, merchant]))
      .rejects.toThrow(/ACTION_NOT_ALLOWED/);
    await expect(pool.query("SELECT * FROM commerce_list_staff_alerts('merchant',$1,$2)", [viewer, merchant]))
      .rejects.toThrow(/ACTION_NOT_ALLOWED/);
    await expect(pool.query("SELECT * FROM commerce_list_staff_alerts('admin',$1)", [disabledAdmin]))
      .rejects.toThrow(/ACTION_NOT_ALLOWED/);
    const { rows: [dispatchState] } = await pool.query(`
      SELECT count(*) FILTER (WHERE j.state='delivered' AND j.audience IN ('merchant','admin'))::int AS staff,
        count(*) FILTER (WHERE j.state='pending' AND j.audience='buyer')::int AS buyer
      FROM commerce_notification_jobs j JOIN commerce_events e ON e.id=j.event_id
      WHERE e.order_id=$1 AND e.event_type='commerce.payment_review_overdue'
    `, [submitted.id]);
    expect(dispatchState).toEqual({ staff: 2, buyer: 1 });

    console.info('[overdue review simulation]', {
      order: submitted.reference,
      messages: [...new Set([...inbox.values()].map(alert => alert.title))],
      adminIncident: 'open, priority 2',
      merchantAction: 'review_payment',
      newAlertsAfterRetry: inbox.size - firstDeliveryCount,
    });
  });

  it('delivers one current reminder and suppresses a queued reminder after payment review', async () => {
    const accepted = (await accept((await create(undefined, 'mpesa')).order)).order;
    const submitted = (await command('buyer', buyer, 'submit_reference', {
      expectedVersion: accepted.aggregateVersion, quoteRevision: accepted.quoteRevision, reference: 'SIMULATE03',
    }, accepted.id)).order;
    // Twenty minutes passed. A delayed scheduler should emit only the current stage.
    await pool.query("UPDATE commerce_orders SET review_due_at=now()+interval '9 minutes' WHERE id=$1", [submitted.id]);
    await Promise.all([
      pool.query('SELECT commerce_schedule_staff_reminders(100)'),
      pool.query('SELECT commerce_schedule_staff_reminders(100)'),
    ]);
    const { rows: reminders } = await pool.query(`
      SELECT (data->>'stage')::int AS stage FROM commerce_events
      WHERE order_id=$1 AND event_type='commerce.payment_staff_reminder'
    `, [submitted.id]);
    expect(reminders).toEqual([{ stage: 20 }]);
    const { rows: [{ id: submissionId }] } = await pool.query(`
      SELECT id FROM commerce_payment_submissions WHERE order_id=$1
    `, [submitted.id]);
    await command('merchant', actor, 'review_payment', {
      expectedVersion: submitted.aggregateVersion, submissionId, decision: 'acknowledge', confirmedMinor: submitted.quote.totalMinor,
    }, submitted.id);
    await pool.query('SELECT commerce_dispatch_staff_alerts(100)');
    const { rows: [state] } = await pool.query(`
      SELECT j.state FROM commerce_notification_jobs j JOIN commerce_events e ON e.id=j.event_id
      WHERE e.order_id=$1 AND e.event_type='commerce.payment_staff_reminder'
    `, [submitted.id]);
    expect(state.state).toBe('suppressed');
    const { rows: alerts } = await pool.query(`
      SELECT id FROM commerce_list_staff_alerts('merchant',$1,$2) WHERE order_id=$3
    `, [actor, merchant, submitted.id]);
    expect(alerts).toEqual([]);
  });

  it('routes a late request reminder to the owner and a 60-minute payment escalation to Ops', async () => {
    const merchantAdmin = randomUUID();
    const ops = randomUUID();
    await pool.query("INSERT INTO auth.users(id,email) VALUES($1,'simulation-merchant-admin@example.com')", [merchantAdmin]);
    await pool.query("INSERT INTO partner_users(partner_id,user_id,role,status) VALUES($1,$2,'admin','active')", [merchant, merchantAdmin]);
    await pool.query("INSERT INTO admin_users(id,email,password_hash,role) VALUES($1,'simulation-ops@example.com','fixture','ops_admin')", [ops]);

    const request = (await create()).order;
    await pool.query("UPDATE commerce_orders SET response_due_at=now()+interval '4 minutes' WHERE id=$1", [request.id]);
    const accepted = (await accept((await create(undefined, 'mpesa')).order)).order;
    const payment = (await command('buyer', buyer, 'submit_reference', {
      expectedVersion: accepted.aggregateVersion, quoteRevision: accepted.quoteRevision, reference: 'SIMULATE04',
    }, accepted.id)).order;
    await pool.query("UPDATE commerce_orders SET review_due_at=now()-interval '31 minutes' WHERE id=$1", [payment.id]);
    await pool.query('SELECT commerce_process_deadline($1)', [payment.id]);
    await pool.query('SELECT commerce_schedule_staff_reminders(100)');
    await pool.query('SELECT commerce_dispatch_staff_alerts(100)');

    const ownerAlerts = await pool.query(`
      SELECT title FROM commerce_list_staff_alerts('merchant',$1,$2) WHERE order_id=$3
    `, [actor, merchant, request.id]);
    const merchantAdminAlerts = await pool.query(`
      SELECT title FROM commerce_list_staff_alerts('merchant',$1,$2) WHERE order_id=$3
    `, [merchantAdmin, merchant, request.id]);
    const opsAlerts = await pool.query(`
      SELECT a.title,i.trigger FROM commerce_list_staff_alerts('admin',$1) a
      JOIN commerce_incidents i ON i.id=a.incident_id WHERE a.order_id=$2
    `, [ops, payment.id]);
    expect(ownerAlerts.rows).toEqual([{ title: 'Order awaiting your response' }]);
    expect(merchantAdminAlerts.rows).toEqual([]);
    expect(opsAlerts.rows).toEqual([{ title: 'Payment review needs escalation', trigger: 'payment_review_overdue' }]);
    const { rows: [access] } = await pool.query(`
      SELECT has_table_privilege('authenticated','commerce_staff_alerts','select') AS table_read,
        has_function_privilege('authenticated','commerce_list_staff_alerts(text,uuid,uuid,integer)','execute') AS rpc_execute
    `);
    expect(access).toEqual({ table_read: false, rpc_execute: false });
  });

  it('tracks admin follow-up independently of merchant payment review and deduplicates replay', async () => {
    const ops = randomUUID();
    const otherOps = randomUUID();
    const finance = randomUUID();
    await pool.query(`INSERT INTO admin_users(id,email,password_hash,role) VALUES
      ($1,'followup-ops@example.com','fixture','ops_admin'),($2,'followup-other@example.com','fixture','ops_admin'),
      ($3,'followup-finance@example.com','fixture','finance_admin')`, [ops, otherOps, finance]);
    const accepted = (await accept((await create(undefined, 'mpesa')).order)).order;
    const submitted = (await command('buyer', buyer, 'submit_reference', {
      expectedVersion: accepted.aggregateVersion, quoteRevision: accepted.quoteRevision, reference: 'FOLLOWUP01',
    }, accepted.id)).order;
    await pool.query("UPDATE commerce_orders SET review_due_at=now()-interval '1 minute' WHERE id=$1", [submitted.id]);
    await pool.query('SELECT commerce_process_deadline($1)', [submitted.id]);
    await pool.query('SELECT commerce_dispatch_staff_alerts(100)');
    const { rows: [incident] } = await pool.query(`SELECT id FROM commerce_incidents WHERE order_id=$1`, [submitted.id]);
    const follow = (staff: string, action: string, note: string | null, id = randomUUID()) => pool.query(
      'SELECT commerce_follow_up_incident($1,$2,$3,$4,$5)', [incident.id, staff, action, note, id],
    );
    await expect(follow(finance, 'claim', null)).rejects.toThrow(/ACTION_NOT_ALLOWED/);
    await follow(ops, 'claim', null);
    await expect(follow(otherOps, 'claim', null)).rejects.toThrow(/INCIDENT_ALREADY_ASSIGNED/);
    await expect(follow(otherOps, 'note', 'Unassigned attempt')).rejects.toThrow(/INCIDENT_NOT_ASSIGNED_TO_YOU/);
    const noteId = randomUUID();
    await follow(ops, 'note', 'Contacted the merchant.');
    await follow(ops, 'note', 'Merchant is checking their records.', noteId);
    await follow(ops, 'note', 'Merchant is checking their records.', noteId);
    await expect(follow(ops, 'note', 'Changed retry payload', noteId)).rejects.toThrow(/IDEMPOTENCY_CONFLICT/);
    const { rows: [beforeReview] } = await pool.query('SELECT payment FROM commerce_orders WHERE id=$1', [submitted.id]);
    expect(beforeReview.payment).toBe('submitted');
    const { rows: [{ id: submissionId }] } = await pool.query('SELECT id FROM commerce_payment_submissions WHERE order_id=$1', [submitted.id]);
    const review = { expectedVersion: submitted.aggregateVersion, submissionId, decision: 'acknowledge', confirmedMinor: submitted.quote.totalMinor };
    const reviewId = randomUUID();
    const result = await command('merchant', actor, 'review_payment', review, submitted.id, reviewId);
    expect(result.order.allowedActions).not.toContain('review_payment');
    expect((await command('merchant', actor, 'review_payment', review, submitted.id, reviewId)).idempotent).toBe(true);
    await expect(follow(ops, 'resolve', null)).rejects.toThrow(/INVALID_FOLLOW_UP/);
    await follow(ops, 'resolve', 'Merchant acknowledged payment.');
    const { rows: [state] } = await pool.query(`SELECT i.state,o.payment FROM commerce_incidents i
      JOIN commerce_orders o ON o.id=i.order_id WHERE i.id=$1`, [incident.id]);
    expect(state).toEqual({ state: 'resolved', payment: 'acknowledged' });
    const { rows: history } = await pool.query(`SELECT action,count(*)::int AS count FROM commerce_incident_activity
      WHERE incident_id=$1 GROUP BY action ORDER BY action`, [incident.id]);
    expect(history).toEqual([{ action: 'claim', count: 1 }, { action: 'note', count: 2 }, { action: 'resolve', count: 1 }]);
  });

  it('suppresses the overdue alert if the merchant reviews the submission before the deadline', async () => {
    const accepted = (await accept((await create(undefined, 'mpesa')).order)).order;
    const submitted = (await command('buyer', buyer, 'submit_reference', {
      expectedVersion: accepted.aggregateVersion,
      quoteRevision: accepted.quoteRevision,
      reference: 'SIMULATE02',
    }, accepted.id)).order;
    const { rows: [{ id: submissionId }] } = await pool.query(`
      SELECT id FROM commerce_payment_submissions WHERE order_id=$1
    `, [submitted.id]);
    await command('merchant', actor, 'review_payment', {
      expectedVersion: submitted.aggregateVersion, submissionId, decision: 'acknowledge', confirmedMinor: submitted.quote.totalMinor,
    }, submitted.id);
    await pool.query(`UPDATE commerce_orders SET review_due_at=now()-interval '1 second' WHERE id=$1`, [submitted.id]);
    await pool.query('SELECT commerce_process_deadline($1)', [submitted.id]);
    const { rows: [{ count }] } = await pool.query(`
      SELECT count(*)::int AS count FROM commerce_events
      WHERE order_id=$1 AND event_type='commerce.payment_review_overdue'
    `, [submitted.id]);
    expect(count).toBe(0);
  });
});

describe("signed buyer deadline alert simulation", () => {
  const keyId = "local-commerce-alerts";
  const secret = "fixture-only-order-alert-signing-key-0001";
  const transportAccepted = { targets: 1, accepted: 1, anyRetryable: false, configError: false, lastError: null };
  let receive: typeof import("@/app/api/internal/notification-events/route").POST;
  let dispatch: typeof import("@/lib/push/dispatch").processPushJobs;

  beforeAll(async () => {
    const migration = (file: string) => readFileSync(resolve(REPO_ROOT, "supabase/migrations", file), "utf8");
    const legacyInbox = migration("036_disputes_notifications_reconciliation.sql");
    // Only the legacy foreign key needs this empty table in the replay.
    await pool.query("CREATE TABLE IF NOT EXISTS merchant_transactions (id uuid PRIMARY KEY)");
    await pool.query(legacyInbox.slice(0, legacyInbox.indexOf("-- ── advance_order_status")));
    await pool.query(`CREATE OR REPLACE FUNCTION fn_touch_updated_at() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN NEW.updated_at := now(); RETURN NEW; END $$;`);
    const webPush = migration("047_web_push_notifications.sql");
    await pool.query(webPush.slice(0, webPush.indexOf("-- ── Voucher notification producers")));
    for (const file of [
      "069_earnings_notifications.sql", "129_restore_marketing_push_enqueue.sql",
      "130_notification_event_ingest.sql", "131_hub_notification_rpc_namespace.sql",
      "132_commerce_buyer_notifications.sql", "133_commerce_revised_terms_notifications.sql",
      "134_commerce_fulfilment_notifications.sql", "135_commerce_extension_notifications.sql",
      "136_commerce_refund_notifications.sql", "137_commerce_merchant_quote_notifications.sql",
    ]) await pool.query(migration(file));

    const rowFunctions = new Set(["ingest_notification_event", "claim_web_push_jobs"]);
    notificationFixture.rpc.mockImplementation(async (name: string, args: Record<string, unknown>) => {
      const entries = Object.entries(args);
      const sqlArgs = entries.map(([param], i) => `${param} => $${i + 1}`).join(", ");
      try {
        const selection = rowFunctions.has(name) ? "*" : `${name}(${sqlArgs}) AS result`;
        const { rows } = await pool.query(
          rowFunctions.has(name) ? `SELECT ${selection} FROM ${name}(${sqlArgs})` : `SELECT ${selection}`,
          entries.map(([, value]) => value),
        );
        return { data: rowFunctions.has(name) ? rows : rows[0].result, error: null };
      } catch (error) {
        const failure = error as { code: string; message: string };
        return { data: null, error: { code: failure.code, message: failure.message } };
      }
    });
    notificationFixture.from.mockImplementation((table) => {
      if (table !== "hub_notification_preferences") throw new Error(`Unexpected query for ${table}`);
      return {
        select: () => ({
          eq: (_key: string, userId: string) => ({
            maybeSingle: async () => ({
              data: (await pool.query("SELECT * FROM hub_notification_preferences WHERE hub_user_id=$1", [userId])).rows[0] ?? null,
              error: null,
            }),
          }),
        }),
      };
    });
    notificationFixture.web.mockResolvedValue(transportAccepted);
    notificationFixture.native.mockResolvedValue(transportAccepted);
    vi.stubEnv("NOTIFICATION_EVENT_KEYS", JSON.stringify({ [keyId]: secret }));
    ({ POST: receive } = await import("@/app/api/internal/notification-events/route"));
    ({ processPushJobs: dispatch } = await import("@/lib/push/dispatch"));
    await pool.query("UPDATE commerce_notification_jobs SET state='suppressed' WHERE audience='buyer'");
  });

  afterAll(() => vi.unstubAllEnvs());

  it("claims only commerce events for the pilot worker", async () => {
    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      const eventKey = randomUUID(), offerKey = randomUUID();
      const target = randomUUID();
      await client.query(`INSERT INTO notification_event_outbox
        (event_key,event_type,occurred_at,aggregate_type,aggregate_id,aggregate_version,subject_canonical_id,merchant_id,correlation_id)
        VALUES ($1,'commerce.payment_review_overdue',now(),'commerce_order',$3,1,
          (SELECT canonical_id FROM hub_user_canonicals WHERE hub_user_id=$4),$5,$3),
          ($2,'voucher_offer.published',now(),'voucher_offer',$3,NULL,NULL,$5,$3)`, [eventKey,offerKey,target,buyer,merchant]);
      const { rows } = await client.query("SELECT event_key,event_type FROM commerce_claim_notification_event_jobs($1,100)", ["pilot-claim-fixture"]);
      expect(rows).toContainEqual({event_key:eventKey,event_type:"commerce.payment_review_overdue"});
      expect(rows.every(row => row.event_type.startsWith("commerce."))).toBe(true);
      expect((await client.query("SELECT processing_by FROM notification_event_outbox WHERE event_key=$1", [offerKey])).rows)
        .toEqual([{processing_by:null}]);
    } finally {
      await client.query("ROLLBACK");
      client.release();
    }
  });

  async function overduePayment(reference: string) {
    const accepted = (await accept((await create(undefined, "mpesa")).order)).order;
    const { order } = await command("buyer", buyer, "submit_reference", {
      expectedVersion: accepted.aggregateVersion, quoteRevision: accepted.quoteRevision, reference,
    }, accepted.id);
    await pool.query("UPDATE commerce_orders SET review_due_at=now()-interval '1 minute' WHERE id=$1", [order.id]);
    await pool.query("SELECT commerce_process_deadline($1)", [order.id]);
    return order;
  }

  async function overdueRequest(orderId: string) {
    await pool.query("UPDATE commerce_orders SET response_due_at=now()-interval '1 minute' WHERE id=$1", [orderId]);
    await pool.query("SELECT commerce_process_deadline($1)", [orderId]);
  }

  async function signedBody(orderId: string, subject?: string, aggregateVersion?: number, eventType?: string) {
    const { rows: [job] } = await pool.query(
      `SELECT * FROM notification_event_outbox WHERE aggregate_type='commerce_order' AND aggregate_id=$1
         AND ($2::int IS NULL OR aggregate_version=$2) AND ($3::text IS NULL OR event_type=$3)`,
      [orderId, aggregateVersion ?? null, eventType ?? null],
    );
    return JSON.stringify({
      eventId: job.event_key,
      eventType: job.event_type,
      schemaVersion: job.schema_version,
      occurredAt: job.occurred_at.toISOString(),
      producer: "akiba-platform",
      aggregateType: job.aggregate_type,
      aggregateId: job.aggregate_id,
      aggregateVersion: job.aggregate_version,
      subjectCanonicalId: subject ?? job.subject_canonical_id,
      merchantId: job.merchant_id,
      correlationId: job.correlation_id,
      data: {
        orderReference: job.data.orderReference,
        deadlineVersion: job.data.deadlineVersion,
        dueAt: new Date(job.data.dueAt).toISOString(),
      },
    });
  }

  function send(body: string, signingBody = body) {
    const timestamp = Math.floor(Date.now() / 1000);
    const requestId = randomUUID();
    const headers = NOTIFICATION_EVENT_SIGNATURE_HEADERS;
    const signature = createHmac("sha256", secret).update(canonicalRequestString({
      timestamp, requestId, method: "POST", path: NOTIFICATION_EVENT_PATH, body: signingBody,
    })).digest("hex");
    return receive(new Request(`http://127.0.0.1${NOTIFICATION_EVENT_PATH}`, {
      method: "POST",
      headers: {
        [headers.keyId]: keyId, [headers.timestamp]: String(timestamp),
        [headers.requestId]: requestId, [headers.signature]: signature,
      },
      body,
    }));
  }

  async function acknowledgeOrder(order: { id: string; aggregateVersion: number; quote: { totalMinor: number } }) {
    const { rows: [submission] } = await pool.query("SELECT id FROM commerce_payment_submissions WHERE order_id=$1", [order.id]);
    return command("merchant", actor, "review_payment", {
      expectedVersion: order.aggregateVersion, submissionId: submission.id, decision: "acknowledge", confirmedMinor: order.quote.totalMinor,
    }, order.id);
  }

  it("forwards both deadline jobs once and routes each buyer notification through the push queue", async () => {
    const requested = (await create()).order;
    await overdueRequest(requested.id);
    const submitted = await overduePayment("SIMDELAY01");
    const proposed = (await command("merchant", actor, "propose_extension", {
      expectedVersion: submitted.aggregateVersion, deadlineType: "fulfilment",
      proposedDueAt: new Date(Date.now() + 7200000).toISOString(), reason: "Later pickup",
    }, submitted.id)).order;
    const { rows: [extension] } = await pool.query("SELECT id FROM commerce_extensions WHERE order_id=$1", [submitted.id]);
    await command("buyer", buyer, "accept_extension", {
      expectedVersion: proposed.aggregateVersion, extensionId: extension.id,
    }, submitted.id);

    const { rows: [{ result: forwarded }] } = await pool.query("SELECT commerce_forward_buyer_alerts() AS result");
    expect(forwarded).toEqual({ forwarded: 2, suppressed: 1, waiting: 0, dead: 0 });
    const { rows: [{ result: repeat }] } = await pool.query("SELECT commerce_forward_buyer_alerts() AS result");
    expect(repeat.forwarded).toBe(0);

    const claimed = await pool.query("SELECT * FROM claim_notification_event_jobs('local-commerce-signer',100)");
    expect(claimed.rows.filter(job => job.aggregate_type === "commerce_order")).toHaveLength(2);

    for (const order of [requested, submitted]) {
      const body = await signedBody(order.id);
      expect(JSON.parse(body).data.deadlineVersion).toBe(order.id === submitted.id ? 2 : 1);
      expect((await send(body + " ", body)).status).toBe(401);
      const response = await send(body);
      expect(response.status).toBe(202);
      expect(await response.json()).toMatchObject({ status: "processed", duplicate: false });
      const replay = await send(body);
      expect(replay.status).toBe(200);
      expect(await replay.json()).toMatchObject({ status: "processed", duplicate: true });
      const changed = JSON.parse(body);
      changed.data.orderReference = "AK-ALTERED";
      expect((await send(JSON.stringify(changed))).status).toBe(409);
    }

    const result = await dispatch();
    expect(result).toMatchObject({ claimed: 2, accepted: 2, suppressed: 0 });
    expect(notificationFixture.web).toHaveBeenCalledTimes(2);
    expect(notificationFixture.native).toHaveBeenCalledTimes(2);
    const payloads = notificationFixture.web.mock.calls.map(([, job, body]) => {
      expect(job.hub_user_id).toBe(buyer);
      expect(job.ttlSeconds).toBeGreaterThan(0);
      expect(job.ttlSeconds).toBeLessThanOrEqual(86400);
      return JSON.parse(body);
    });
    expect(payloads.map(message => message.title)).toEqual(expect.arrayContaining(["Order request expired", "Payment review delayed"]));
    expect(payloads.map(message => resolveNotificationRoute(message.url))).toEqual(expect.arrayContaining([
      `/profile/orders/${requested.id}`, `/profile/orders/${submitted.id}`,
    ]));
    expect(JSON.stringify(payloads)).not.toMatch(/SIMDELAY01|orderReference|buyerUserId|merchantId/);
    expect((await pool.query("SELECT status FROM web_push_jobs")).rows).toEqual([{ status: "completed" }, { status: "completed" }]);
  });

  it("quarantines a validly signed event for a canonical member who does not own the order", async () => {
    const order = await overduePayment("SIMDELAY02");
    await pool.query("SELECT commerce_forward_buyer_alerts()");
    const { rows: [other] } = await pool.query("SELECT canonical_id FROM hub_user_canonicals WHERE hub_user_id=$1", [actor]);
    const response = await send(await signedBody(order.id, other.canonical_id));
    expect(response.status).toBe(202);
    expect(await response.json()).toMatchObject({ status: "quarantined", quarantineReason: "commerce_event_mismatch" });
    const audit = await pool.query("SELECT details FROM notification_event_quarantine WHERE event_type='commerce.payment_review_overdue' AND reason='commerce_event_mismatch'");
    expect(audit.rows).toEqual([{ details: { reason: "recipient_or_order_mismatch" } }]);
    expect((await pool.query("SELECT id FROM notification_outbox WHERE deep_link=$1", [`/me/online-orders/${order.id}`])).rowCount).toBe(0);
  });

  it("suppresses resolved payment before materialization and rechecks pending pushes before either provider", async () => {
    const staleAtHub = await overduePayment("SIMDELAY03");
    const staleAtPush = await overduePayment("SIMDELAY04");
    const optedOut = (await create()).order;
    await overdueRequest(optedOut.id);
    await pool.query("SELECT commerce_forward_buyer_alerts()");
    await acknowledgeOrder(staleAtHub);
    const accepted = await send(await signedBody(staleAtHub.id));
    expect(accepted.status).toBe(202);
    expect(await accepted.json()).toMatchObject({ status: "processed" });
    expect((await pool.query("SELECT terminal_reason FROM notification_event_inbox WHERE aggregate_id=$1", [staleAtHub.id])).rows)
      .toEqual([{ terminal_reason: "stale_order_alert" }]);
    expect((await send(await signedBody(staleAtPush.id))).status).toBe(202);
    await acknowledgeOrder(staleAtPush);
    const before = notificationFixture.web.mock.calls.length;
    expect(await dispatch()).toMatchObject({ claimed: 1, accepted: 0, suppressed: 1 });
    expect(notificationFixture.web).toHaveBeenCalledTimes(before);
    expect(notificationFixture.native).toHaveBeenCalledTimes(before);

    await pool.query("INSERT INTO hub_notification_preferences(hub_user_id, orders_enabled) VALUES($1, false)", [buyer]);
    expect((await send(await signedBody(optedOut.id))).status).toBe(202);
    expect(await dispatch()).toMatchObject({ claimed: 1, accepted: 0, suppressed: 1 });
    expect(notificationFixture.web).toHaveBeenCalledTimes(before);
    expect(notificationFixture.native).toHaveBeenCalledTimes(before);
    const reasons = await pool.query("SELECT last_error FROM web_push_jobs WHERE status='suppressed' ORDER BY last_error");
    expect(reasons.rows).toEqual([{ last_error: "ORDER_ALERT_STALE" }, { last_error: "category disabled by user preference" }]);
  });

  it("notifies the buyer about the current revised terms and suppresses a superseded push", async () => {
    await pool.query("UPDATE hub_notification_preferences SET orders_enabled=true WHERE hub_user_id=$1", [buyer]);
    const initial = (await create()).order;
    const revise = async (order: { id: string; aggregateVersion: number; quoteRevision: number }, reason: string) =>
      (await command("merchant", actor, "revise_quote", {
        expectedVersion: order.aggregateVersion, baseQuoteRevision: order.quoteRevision,
        changes: { readyDueAt: new Date(Date.now() + 3 * 3600000).toISOString() }, reason,
      }, order.id)).order;

    const first = await revise(initial, "First collection time");
    await pool.query("SELECT commerce_forward_buyer_alerts()");
    expect(await (await send(await signedBody(first.id))).json()).toMatchObject({ status: "processed" });
    const second = await revise(first, "Revised collection time");
    await pool.query("SELECT commerce_forward_buyer_alerts()");
    const body = await signedBody(second.id, undefined, second.aggregateVersion);
    expect(await (await send(body)).json()).toMatchObject({ status: "processed", duplicate: false });
    expect(await (await send(body)).json()).toMatchObject({ status: "processed", duplicate: true });
    const sent = notificationFixture.native.mock.calls.length;
    expect(await dispatch()).toMatchObject({ claimed: 2, accepted: 1, suppressed: 1 });
    expect(notificationFixture.native).toHaveBeenCalledTimes(sent + 1);
    const [, push, payload] = notificationFixture.web.mock.calls.at(-1)!;
    expect(push.ttlSeconds).toBeGreaterThan(0);
    expect(push.ttlSeconds).toBeLessThanOrEqual(7200);
    expect(JSON.parse(payload).title).toBe("Review updated order terms");
    expect(resolveNotificationRoute(JSON.parse(payload).url)).toBe(`/profile/orders/${second.id}`);
  });

  it('sends one private buyer alert for dispatch and pickup readiness, dropping a pending push after collection', async () => {
    const delivery = await startFulfilment(await fulfilmentOrder('delivery'), 'delivery');
    const pickup = await startFulfilment(await fulfilmentOrder('pickup'), 'pickup');
    const collected = await startFulfilment(await fulfilmentOrder('pickup'), 'pickup');
    await pool.query('SELECT commerce_forward_buyer_alerts(100)');
    for (const order of [delivery, pickup, collected]) {
      const body = await signedBody(order.id);
      expect(await (await send(body)).json()).toMatchObject({ status: 'processed', duplicate: false });
      expect(await (await send(body)).json()).toMatchObject({ status: 'processed', duplicate: true });
    }
    await command('buyer', buyer, 'confirm_receipt', { expectedVersion: collected.aggregateVersion }, collected.id);
    notificationFixture.web.mockClear();
    notificationFixture.native.mockClear();
    expect(await dispatch()).toMatchObject({ claimed: 3, accepted: 2, suppressed: 1 });
    const messages = notificationFixture.web.mock.calls.map(([, job, body]) => {
      expect(job.hub_user_id).toBe(buyer);
      return JSON.parse(body);
    });
    expect(messages).toEqual(expect.arrayContaining([
      expect.objectContaining({ title: 'Your order is on its way', url: expect.stringContaining(delivery.id) }),
      expect.objectContaining({ title: 'Your order is ready for pickup', url: expect.stringContaining(pickup.id) }),
    ]));
    expect(JSON.stringify(messages)).not.toMatch(/Synthetic address|orderReference|deadlineVersion|pinDigest/);
  });

  it('schedules each pickup reminder once and suppresses an old reminder after the buyer accepts a new deadline', async () => {
    const pickup = await startFulfilment(await fulfilmentOrder('pickup'), 'pickup');
    const finalWindow = await startFulfilment(await fulfilmentOrder('pickup'), 'pickup');
    await pool.query(`UPDATE commerce_events SET created_at=now()-interval '25 hours'
      WHERE order_id=ANY($1::uuid[]) AND event_type='commerce.mark_pickup_ready'`, [[pickup.id, finalWindow.id]]);
    await pool.query("UPDATE commerce_orders SET collection_due_at=now()+interval '1 hour' WHERE id=$1", [finalWindow.id]);
    await Promise.all([pool.query('SELECT commerce_schedule_pickup_collection_reminders(100)'), pool.query('SELECT commerce_schedule_pickup_collection_reminders(100)')]);
    await pool.query('SELECT commerce_schedule_pickup_collection_reminders(100)');
    const eventTypes = ['commerce.pickup_collection_reminder', 'commerce.pickup_collection_due_soon'];
    const { rows } = await pool.query('SELECT event_type FROM commerce_events WHERE order_id=ANY($1::uuid[]) AND event_type=ANY($2::text[]) ORDER BY event_type',
      [[pickup.id, finalWindow.id], eventTypes]);
    expect(rows.map(row => row.event_type)).toEqual([...eventTypes].sort());
    await pool.query('SELECT commerce_forward_buyer_alerts(100)');
    expect(await (await send(await signedBody(pickup.id, undefined, undefined, eventTypes[0]))).json()).toMatchObject({ status: 'processed' });
    expect(await (await send(await signedBody(finalWindow.id, undefined, undefined, eventTypes[1]))).json()).toMatchObject({ status: 'processed' });
    const proposed = (await command('merchant', actor, 'propose_extension', {
      expectedVersion: pickup.aggregateVersion, deadlineType: 'collection',
      proposedDueAt: new Date(Date.now()+72*3600000).toISOString(), reason: 'Later collection',
    }, pickup.id)).order;
    const { rows: [extension] } = await pool.query('SELECT id FROM commerce_extensions WHERE order_id=$1', [pickup.id]);
    await command('buyer', buyer, 'accept_extension', { expectedVersion: proposed.aggregateVersion, extensionId: extension.id }, pickup.id);
    notificationFixture.web.mockClear();
    expect(await dispatch()).toMatchObject({ claimed: 2, accepted: 1, suppressed: 1 });
    const [, job, body] = notificationFixture.web.mock.calls[0];
    expect(job.ttlSeconds).toBeLessThanOrEqual(3600);
    expect(JSON.parse(body)).toMatchObject({ title: 'Pickup deadline soon', url: expect.stringContaining(finalWindow.id) });
  });

  it('informs the buyer after missed dispatch and collection deadlines while keeping a paid pickup open', async () => {
    const delivery = await fulfilmentOrder('delivery');
    const unpaid = await startFulfilment(await fulfilmentOrder('pickup'), 'pickup');
    const ready = await startFulfilment(await fulfilmentOrder('pickup'), 'pickup');
    const paid = (await command('merchant', actor, 'acknowledge_cash', {
      expectedVersion: ready.aggregateVersion, collectedMinor: ready.quote.totalMinor,
    }, ready.id)).order;
    await pool.query("UPDATE commerce_orders SET fulfilment_due_at=now()-interval '1 minute' WHERE id=$1", [delivery.id]);
    await pool.query("UPDATE commerce_orders SET collection_due_at=now()-interval '1 minute' WHERE id=ANY($1::uuid[])", [[unpaid.id, paid.id]]);
    for (const order of [delivery, unpaid, paid]) {
      await pool.query('SELECT commerce_process_deadline($1)', [order.id]);
      await pool.query('SELECT commerce_process_deadline($1)', [order.id]);
    }
    await pool.query('SELECT commerce_forward_buyer_alerts(100)');
    for (const [order, event] of [[delivery, 'commerce.fulfilment_overdue'], [unpaid, 'commerce.pickup_collection_overdue'], [paid, 'commerce.pickup_collection_overdue']]) {
      expect(await (await send(await signedBody(order.id, undefined, undefined, event))).json()).toMatchObject({ status: 'processed', duplicate: false });
    }
    expect(await dispatch()).toMatchObject({ claimed: 3, accepted: 3, suppressed: 0 });
    const { rows: [states] } = await pool.query("SELECT commerce_order_view($1,$4,'buyer') AS delivery,commerce_order_view($2,$4,'buyer') AS unpaid,commerce_order_view($3,$4,'buyer') AS paid", [delivery.id, unpaid.id, paid.id, buyer]);
    expect(states.unpaid).toMatchObject({ agreement: 'expired', payment: 'not_submitted' });
    expect(states.paid).toMatchObject({ agreement: 'agreed', payment: 'acknowledged', completedAt: null, refund: 'none' });
    expect(getOrderStatus(states.delivery, Date.now()).title).toBe('Dispatch delayed');
    expect(getOrderStatus(states.unpaid, Date.now()).title).toBe('Pickup window ended');
    expect(getOrderStatus(states.paid, Date.now()).title).toBe('Pickup deadline passed');
    const { rows: [{ count }] } = await pool.query('SELECT count(*)::int AS count FROM commerce_incidents WHERE order_id=ANY($1::uuid[])', [[delivery.id, unpaid.id, paid.id]]);
    expect(count).toBe(3);
  });

  it('alerts the buyer to the latest deadline proposal even when the merchant reuses the proposed time', async () => {
    const order = await fulfilmentOrder('delivery');
    const due = new Date(Date.now() + 3 * 3600000).toISOString();
    const propose = (version: number, reason: string) => command('merchant', actor, 'propose_extension', {
      expectedVersion: version, deadlineType: 'fulfilment', proposedDueAt: due, reason,
    }, order.id);
    const first = (await propose(order.aggregateVersion, 'Original ETA')).order;
    await pool.query('SELECT commerce_forward_buyer_alerts(100)');
    const firstBody = await signedBody(order.id, undefined, first.aggregateVersion, 'commerce.propose_extension');
    expect(await (await send(firstBody)).json()).toMatchObject({ status: 'processed', duplicate: false });
    const second = (await propose(first.aggregateVersion, 'Updated reason')).order;
    await pool.query('SELECT commerce_forward_buyer_alerts(100)');
    const secondBody = await signedBody(order.id, undefined, second.aggregateVersion, 'commerce.propose_extension');
    expect(await (await send(secondBody)).json()).toMatchObject({ status: 'processed', duplicate: false });
    notificationFixture.web.mockClear();
    expect(await dispatch()).toMatchObject({ claimed: 2, accepted: 1, suppressed: 1 });
    const [, job, payload] = notificationFixture.web.mock.calls[0];
    expect(job.hub_user_id).toBe(buyer);
    expect(JSON.parse(payload)).toMatchObject({ title: 'The merchant proposed a new deadline', url: expect.stringContaining(order.id) });
    expect(payload).not.toContain('Updated reason');
  });

  it('delivers the current refund report to the buyer and drops the superseded appeal notification', async () => {
    const admin = randomUUID();
    await pool.query("INSERT INTO admin_users(id,email,password_hash,role) VALUES($1,$2,'fixture','super_admin')",[admin,`refund-alert-${admin}@example.test`]);
    let order = await startFulfilment(await fulfilmentOrder('pickup'),'pickup');
    order = (await command('merchant',actor,'acknowledge_cash',{expectedVersion:order.aggregateVersion,collectedMinor:order.quote.totalMinor},order.id)).order;
    order = (await command('buyer',buyer,'request_cancellation',{expectedVersion:order.aggregateVersion,reason:'Cannot collect'},order.id)).order;
    const issueId = order.issue.id;
    order = (await command('admin',admin,'decide_appeal',{expectedVersion:order.aggregateVersion,issueId,outcome:'cancellation_refund_pending',
      reason:'Direct refund agreed',accountingOutcome:{reward:'hold',restoreVoucher:false}},order.id)).order;
    await pool.query('SELECT commerce_forward_buyer_alerts(100)');
    expect(await (await send(await signedBody(order.id, undefined, order.aggregateVersion, 'commerce.decide_appeal'))).json()).toMatchObject({status:'processed'});
    order = (await command('merchant',actor,'record_refund',{expectedVersion:order.aggregateVersion,issueId,reference:'SYNTH-REF-0009',
      refundedMinor:order.quote.refundableMinor,sentAt:new Date().toISOString()},order.id)).order;
    await pool.query('SELECT commerce_forward_buyer_alerts(100)');
    const refundBody = await signedBody(order.id, undefined, order.aggregateVersion, 'commerce.record_refund');
    expect(await (await send(refundBody)).json()).toMatchObject({status:'processed',duplicate:false});
    expect(await (await send(refundBody)).json()).toMatchObject({status:'processed',duplicate:true});
    notificationFixture.web.mockClear();
    expect(await dispatch()).toMatchObject({claimed:2,accepted:1,suppressed:1});
    const [, job, payload] = notificationFixture.web.mock.calls[0];
    expect(job.hub_user_id).toBe(buyer);
    expect(JSON.parse(payload)).toMatchObject({title:'Merchant reported a refund',url:expect.stringContaining(order.id)});
    expect(payload).not.toContain('SYNTH-REF-0009');
  });

  it('alerts the bound buyer about a new merchant quote and suppresses a queued alert after decline', async () => {
    const productId = randomUUID();
    await pool.query("INSERT INTO commerce_products(id,merchant_id,name,price_minor,publication,on_hand) VALUES($1,$2,'Quote alert fixture',100000,'published',2)", [productId,merchant]);
    const orders = [];
    for (const _ of [0, 1]) {
      const code = await buyerQuoteCode(buyer);
      const { rows: [{result:{order}}] } = await sendMerchantQuote(code,productId,100000);
      orders.push(order);
    }
    await pool.query('SELECT commerce_forward_buyer_alerts(100)');
    for (const order of orders) {
      const body = await signedBody(order.id,undefined,order.aggregateVersion,'commerce.quote_revised');
      expect(await (await send(body)).json()).toMatchObject({status:'processed',duplicate:false});
    }
    const [current, declined] = orders;
    await command('buyer',buyer,'decline_quote',{expectedVersion:declined.aggregateVersion,quoteRevision:declined.quoteRevision},declined.id);
    notificationFixture.web.mockClear();
    expect(await dispatch()).toMatchObject({claimed:2,accepted:1,suppressed:1});
    const [, job, payload] = notificationFixture.web.mock.calls[0];
    expect(job.hub_user_id).toBe(buyer);
    expect(JSON.parse(payload)).toMatchObject({title:'A merchant sent you a quote',url:expect.stringContaining(current.id)});
    await command('buyer',buyer,'decline_quote',{expectedVersion:current.aggregateVersion,quoteRevision:current.quoteRevision},current.id);
  });
});

describe("merchant device order push simulation", () => {
  const endpoint = "https://fcm.googleapis.com/fcm/send/synthetic-merchant-device";
  let send: typeof import("@/lib/push/merchantOrders").processMerchantOrderPushes;
  let ops: string;

  beforeAll(async () => {
    // The earlier suites exercise their own staff alerts.
    await pool.query("UPDATE commerce_staff_alerts SET created_at=now()-interval '3 hours'");
    await pool.query("UPDATE commerce_notification_jobs SET state='suppressed' WHERE audience='merchant' AND state='pending'");
    ops = randomUUID();
    await pool.query("INSERT INTO admin_users(id,email,password_hash,role) VALUES($1,$2,'fixture','ops_admin')", [ops, `device-ops-${ops}@example.com`]);
    const setReturning = new Set(["commerce_claim_merchant_pushes", "commerce_merchant_push_target"]);
    notificationFixture.rpc.mockImplementation(async (name: string, args: Record<string, unknown>) => {
      const values = Object.values(args);
      const placeholders = values.map((_, i) => "$" + (i + 1)).join(", ");
      const call = `${name}(${placeholders})`;
      const { rows } = await pool.query(setReturning.has(name) ? `SELECT * FROM ${call}` : `SELECT ${call} AS result`, values);
      return { data: setReturning.has(name) ? rows : rows[0].result, error: null };
    });
    for (const key of ["PUBLIC_KEY", "PRIVATE_KEY", "SUBJECT"]) vi.stubEnv(`MERCHANT_ORDER_PUSH_VAPID_${key}`, "synthetic-only");
    ({ processMerchantOrderPushes: send } = await import("@/lib/push/merchantOrders"));
  });

  afterAll(() => vi.unstubAllEnvs());

  const registration = (user: string, action: string, destination = endpoint) => pool.query(
    "SELECT commerce_manage_merchant_push($1,$2,$3,$4,$5,$6) AS enabled",
    [merchant, user, action, destination, "A".repeat(87), "B".repeat(22)],
  );
  const summarize = (incident: string, operator = ops) => pool.query(
    "SELECT status,targets::int FROM commerce_incident_merchant_push($1,$2) ORDER BY status", [incident, operator],
  );
  const materialize = () => pool.query("SELECT commerce_dispatch_staff_alerts(100)");

  async function paymentAlert(reference: string) {
    const offer = (await accept((await create(undefined, "mpesa")).order)).order;
    const submitted = (await command("buyer", buyer, "submit_reference", {
      expectedVersion: offer.aggregateVersion, quoteRevision: offer.quoteRevision, reference,
    }, offer.id)).order;
    await pool.query("UPDATE commerce_orders SET review_due_at=now()-interval '1 minute' WHERE id=$1", [submitted.id]);
    await pool.query("SELECT commerce_process_deadline($1)", [submitted.id]);
    await materialize();
    const { rows: [incident] } = await pool.query("SELECT id FROM commerce_incidents WHERE order_id=$1 AND trigger='payment_review_overdue'", [submitted.id]);
    return { submitted, incident: incident.id as string };
  }

  it("registers only a merchant owner or admin and sends a new order once", async () => {
    await expect(registration(buyer, "enable")).rejects.toThrow(/ACTION_NOT_ALLOWED/);
    await expect(registration(actor, "enable", "https://example.test/arbitrary")).rejects.toThrow(/check constraint/);
    expect((await registration(actor, "enable")).rows).toEqual([{ enabled: true }]);
    const { order } = await create();
    await materialize();
    notificationFixture.merchantWeb.mockReset().mockResolvedValue({ statusCode: 201 });

    expect(await send()).toMatchObject({ queued: 1, claimed: 1, accepted: 1 });
    expect(await send()).toMatchObject({ queued: 0, claimed: 0 });
    expect(notificationFixture.merchantWeb).toHaveBeenCalledTimes(1);
    const [, payload, options] = notificationFixture.merchantWeb.mock.calls[0];
    expect(JSON.parse(payload)).toMatchObject({ v: 1, type: "commerce.request_created", url: `/commerce/orders/${order.id}` });
    expect(Object.keys(JSON.parse(payload)).sort()).toEqual(["id", "type", "url", "v"]);
    expect(options.TTL).toBeGreaterThan(0);
    expect(options.TTL).toBeLessThanOrEqual(600);
  });

  it("sends a current payment submission immediately", async () => {
    const order = (await accept((await create(undefined, "mpesa")).order)).order;
    await command("buyer", buyer, "submit_reference", {
      expectedVersion: order.aggregateVersion, quoteRevision: order.quoteRevision, reference: "DEVICEPAY0",
    }, order.id);
    await materialize();
    notificationFixture.merchantWeb.mockClear();
    expect(await send()).toMatchObject({ accepted: 1 });
    expect(JSON.parse(notificationFixture.merchantWeb.mock.calls[0][1])).toMatchObject({
      type: "commerce.submit_reference", url: `/commerce/orders/${order.id}`,
    });
  });

  it("retries a 30-minute alert, reports provider acceptance to Ops, and excludes non-admins", async () => {
    const { incident, submitted } = await paymentAlert("DEVICEPAY1");
    notificationFixture.merchantWeb.mockReset().mockRejectedValueOnce({ statusCode: 503 }).mockResolvedValue({ statusCode: 201 });
    expect(await send()).toMatchObject({ retrying: 1, accepted: 0 });
    expect((await summarize(incident)).rows).toEqual([{ status: "no_device", targets: 1 }, { status: "retry", targets: 1 }]);
    expect(await send()).toMatchObject({ claimed: 0 });
    await pool.query("UPDATE commerce_merchant_push_deliveries SET next_attempt_at=now() WHERE status='retry'");
    expect(await send()).toMatchObject({ accepted: 1 });
    const first = notificationFixture.merchantWeb.mock.calls[0];
    const retry = notificationFixture.merchantWeb.mock.calls[1];
    expect(retry[1]).toEqual(first[1]);
    expect(retry[2].topic).toEqual(first[2].topic);
    expect(JSON.parse(retry[1])).toMatchObject({
      type: "commerce.payment_review_overdue", url: `/commerce/orders/${submitted.id}`,
    });
    expect(JSON.stringify(retry[1])).not.toContain("DEVICEPAY1");
    expect((await summarize(incident)).rows).toEqual([{ status: "no_device", targets: 1 }, { status: "provider_accepted", targets: 1 }]);
    await expect(summarize(incident, actor)).rejects.toThrow(/ACTION_NOT_ALLOWED/);
  });

  it("suppresses a queued payment alert after acknowledgement and audits missing devices", async () => {
    const { incident, submitted } = await paymentAlert("DEVICEPAY2");
    await pool.query("SELECT commerce_queue_merchant_pushes(100)");
    const { rows: [{ id }] } = await pool.query("SELECT id FROM commerce_payment_submissions WHERE order_id=$1", [submitted.id]);
    await command("merchant", actor, "review_payment", {
      expectedVersion: submitted.aggregateVersion, submissionId: id, decision: "acknowledge", confirmedMinor: submitted.quote.totalMinor,
    }, submitted.id);
    notificationFixture.merchantWeb.mockClear();
    expect(await send()).toMatchObject({ suppressed: 1 });
    expect(notificationFixture.merchantWeb).not.toHaveBeenCalled();
    expect((await summarize(incident)).rows).toEqual([{ status: "no_device", targets: 1 }, { status: "suppressed", targets: 1 }]);

    await registration(actor, "disable");
    const next = await paymentAlert("DEVICEPAY3");
    await send();
    expect((await summarize(next.incident)).rows).toEqual([{ status: "no_device", targets: 2 }]);
  });

  it("retires an expired subscription so the next incident shows no registered device", async () => {
    await registration(actor, "enable");
    const current = await paymentAlert("DEVICEPAY4");
    notificationFixture.merchantWeb.mockReset().mockRejectedValue({ statusCode: 410 });
    expect(await send()).toMatchObject({ failed: 1 });
    expect((await summarize(current.incident)).rows).toEqual([{ status: "failed", targets: 1 }, { status: "no_device", targets: 1 }]);
    expect((await registration(actor, "status")).rows).toEqual([{ enabled: false }]);
  });

  it("sends the unanswered request escalation after the order expires", async () => {
    await registration(actor, "enable");
    const { order } = await create();
    await pool.query("UPDATE commerce_orders SET response_due_at=now()-interval '1 minute' WHERE id=$1", [order.id]);
    await pool.query("SELECT commerce_process_deadline($1)", [order.id]);
    await materialize();
    notificationFixture.merchantWeb.mockReset().mockResolvedValue({ statusCode: 201 });
    expect(await send()).toMatchObject({ queued: 1, accepted: 1 });
    expect(JSON.parse(notificationFixture.merchantWeb.mock.calls[0][1])).toMatchObject({
      type: "commerce.merchant_response_overdue", url: `/commerce/orders/${order.id}`,
    });
    expect((await pool.query("SELECT agreement FROM commerce_orders WHERE id=$1", [order.id])).rows).toEqual([{ agreement: "expired" }]);
  });

  it('notifies merchants and Ops about both breaches and stops a merchant push once dispatch is recorded', async () => {
    const delivery = await fulfilmentOrder('delivery');
    const pickup = await startFulfilment(await fulfilmentOrder('pickup'), 'pickup');
    await pool.query("UPDATE commerce_orders SET fulfilment_due_at=now()-interval '1 minute' WHERE id=$1", [delivery.id]);
    await pool.query("UPDATE commerce_orders SET collection_due_at=now()-interval '1 minute' WHERE id=$1", [pickup.id]);
    for (const order of [delivery, pickup]) await pool.query('SELECT commerce_process_deadline($1)', [order.id]);
    await materialize();
    await materialize();
    const { rows: alerts } = await pool.query(`SELECT audience,recipient_id,order_id,title FROM commerce_staff_alerts
      WHERE order_id=ANY($1::uuid[]) AND incident_id IS NOT NULL AND recipient_id IN ($2,$3)`, [[delivery.id,pickup.id], actor, ops]);
    expect(alerts).toHaveLength(4);
    for (const [orderId, title] of [[delivery.id, 'Dispatch overdue'], [pickup.id, 'Pickup not collected']]) {
      expect(alerts.filter(alert => alert.order_id === orderId)).toEqual(expect.arrayContaining([
        { audience: 'merchant', recipient_id: actor, order_id: orderId, title },
        { audience: 'admin', recipient_id: ops, order_id: orderId, title },
      ]));
    }
    await pool.query('SELECT commerce_queue_merchant_pushes(100)');
    await startFulfilment(delivery, 'delivery');
    notificationFixture.merchantWeb.mockReset().mockResolvedValue({ statusCode: 201 });
    expect(await send()).toMatchObject({ accepted: 1, suppressed: 1 });
    expect(notificationFixture.merchantWeb).toHaveBeenCalledTimes(1);
    expect(JSON.parse(notificationFixture.merchantWeb.mock.calls[0][1])).toMatchObject({
      type: 'commerce.pickup_collection_overdue', url: `/commerce/orders/${pickup.id}`,
    });
    const { rows: [incident] } = await pool.query("SELECT id FROM commerce_incidents WHERE order_id=$1 AND trigger='pickup_collection_overdue'", [pickup.id]);
    expect((await summarize(incident.id)).rows).toContainEqual({ status: 'provider_accepted', targets: 1 });
  });
});

describe("merchant catalogue publishing", () => {
  const details = {
    name: "Nairobi canvas tote", sku: "", description: "Heavy canvas", priceMinor: 160075,
    availability: "tracked", onHand: 3, leadTimeMinutes: null, delivery: true, pickup: true,
  };
  type ProductDetails = Omit<typeof details, "leadTimeMinutes"> & { leadTimeMinutes: number | null };
  async function save(id: string, version: number, action: string, data: ProductDetails = details, photoId: string | null = null, actingAs = actor) {
    const { rows } = await pool.query("SELECT commerce_save_catalogue_product($1,$2,$3,$4,$5,$6,$7) AS product",
      [actingAs, merchant, id, version, action, data, photoId]);
    return rows[0].product;
  }
  async function attach(id: string) {
    const photoId = randomUUID();
    const key = `${merchant}/${id}/${photoId}.webp`;
    await pool.query("INSERT INTO storage.objects(bucket_id,name) VALUES('commerce-product-photos',$1)", [key]);
    return { photoId, key };
  }
  async function shop() {
    const { rows } = await pool.query("SELECT commerce_catalog_read($1,'shops') AS shop", [merchant]);
    return rows[0].shop.products;
  }
  async function photo(id: string) {
    return (await pool.query("SELECT commerce_catalog_photo($1) AS key", [id])).rows[0].key;
  }

  it("creates and publishes a KES draft with a private cover photo, and hides it again on unpublish", async () => {
    const id = randomUUID();
    const draft = await save(id, 0, "save");
    expect(draft).toMatchObject({ id, version: 1, publication: "draft" });
    expect(await shop()).not.toContainEqual(expect.objectContaining({ id }));
    await expect(save(id, 1, "publish")).rejects.toThrow(/PHOTO_REQUIRED/);

    const cover = await attach(id);
    const staged = await save(id, 1, "save", details, cover.photoId);
    expect(staged).toMatchObject({ id, version: 2, publication: "draft" });
    expect(await photo(id)).toBeNull();
    const published = await save(id, 2, "publish");
    expect(published).toMatchObject({ id, version: 3, publication: "published" });
    expect(await shop()).toContainEqual(expect.objectContaining({
      id, name: details.name, price_minor: 160075, available: true, photo_url: `/api/v1/commerce/products/${id}/photo`,
    }));
    expect(await photo(id)).toBe(cover.key);
    await expect(save(id, 2, "unpublish")).rejects.toThrow(/STALE_PRODUCT/);
    await save(id, 3, "unpublish");
    expect(await shop()).not.toContainEqual(expect.objectContaining({ id }));
    expect(await photo(id)).toBeNull();
  });

  it("keeps shop eligibility, validates both fulfilment models and rejects another account or product's photo", async () => {
    const id = randomUUID();
    const madeToOrder = { ...details, availability: "made_to_order", leadTimeMinutes: 120, onHand: 0, delivery: false };
    await expect(save(id, 0, "save", madeToOrder, null, buyer)).rejects.toThrow(/ACTION_NOT_ALLOWED/);
    await expect(save(id, 0, "save", { ...madeToOrder, leadTimeMinutes: null })).rejects.toThrow(/INVALID_PRODUCT/);
    await expect(save(id, 0, "save", { ...madeToOrder, pickup: false })).rejects.toThrow(/INVALID_PRODUCT/);
    const unrelatedCover = await attach(randomUUID());
    await expect(save(id, 0, "publish", madeToOrder, unrelatedCover.photoId)).rejects.toThrow(/PHOTO_UNAVAILABLE/);
    const ownCover = await attach(id);
    await save(id, 0, "publish", madeToOrder, ownCover.photoId);
    expect(await shop()).toContainEqual(expect.objectContaining({ id, availability: "made_to_order", lead_time_minutes: 120, pickup: true, delivery: false }));
    await pool.query("UPDATE commerce_settings SET enabled=false WHERE merchant_id=$1", [merchant]);
    try {
      expect(await shop()).toEqual([]);
      expect(await photo(id)).toBeNull();
    } finally {
      await pool.query("UPDATE commerce_settings SET enabled=true WHERE merchant_id=$1", [merchant]);
    }
  });

  it("protects reserved stock and accepted prices through edits and invalidates stale inventory after pickup", async () => {
    const id = randomUUID();
    const cover = await attach(id);
    await save(id, 0, "publish", details, cover.photoId);
    const accepted = (await accept((await create([{ productId: id, quantity: 2 }])).order)).order;
    await expect(save(id, 1, "save", { ...details, onHand: 1 })).rejects.toThrow(/STOCK_RESERVED/);
    const updated = await save(id, 1, "save", { ...details, priceMinor: 190000 });
    expect(updated.version).toBe(2);
    const { rows } = await pool.query("SELECT commerce_order_view($1,$2,'buyer') AS view", [accepted.id, buyer]);
    expect(rows[0].view.quote.totalMinor).toBe(320150);
    expect(await shop()).toContainEqual(expect.objectContaining({ id, price_minor: 190000 }));
    const ready = (await command("merchant", actor, "mark_pickup_ready", { expectedVersion: accepted.aggregateVersion },
      accepted.id, randomUUID(), { pinCiphertext: "test-only-encrypted-envelope-00000000", pinDigest: "a".repeat(64), pinKeyId: "test" })).order;
    await command("buyer", buyer, "confirm_receipt", { expectedVersion: ready.aggregateVersion }, ready.id);
    await expect(save(id, 2, "save", details)).rejects.toThrow(/STALE_PRODUCT/);
    expect((await pool.query("SELECT on_hand,reserved FROM commerce_products WHERE id=$1", [id])).rows)
      .toEqual([{ on_hand: 1, reserved: 0 }]);
  });
});

describe('buyer checkout preview and confirmed request', () => {
  it('quotes eligible vouchers and Miles without holds, rejects price changes atomically, and submits a cash order once', async () => {
    const checkoutProduct = randomUUID();
    const template = randomUUID();
    const inStoreTemplate = randomUUID();
    const voucherId = randomUUID();
    const inStoreVoucher = randomUUID();
    const items = [{ productId: checkoutProduct, quantity: 1 }];

    await pool.query(`INSERT INTO commerce_products(id,merchant_id,name,price_minor,publication,on_hand)
      VALUES($1,$2,'Checkout tote',160075,'published',1)`, [checkoutProduct, merchant]);
    await pool.query(`INSERT INTO spend_voucher_templates(id,partner_id,title,voucher_type,discount_kes,lifecycle_state,active,online_eligible,global_cap)
      VALUES($1,$3,'Checkout discount','fixed_off',150,'published',true,true,10),
            ($2,$3,'In-store discount','fixed_off',150,'published',true,false,10)`, [template, inStoreTemplate, merchant]);
    await pool.query(`INSERT INTO issued_vouchers(id,hub_user_id,merchant_id,voucher_template_id,code,status)
      VALUES($1,$3,$4,$5,$1::uuid::text,'issued'),($2,$3,$4,$6,$2::uuid::text,'issued')`,
      [voucherId, inStoreVoucher, buyer, merchant, template, inStoreTemplate]);

    const preview = async (quantity = 1) => {
      const { rows } = await pool.query("SELECT commerce_checkout_preview($1,$2,'pickup',$3) AS result", [
        buyer, merchant, JSON.stringify([{ productId: checkoutProduct, quantity }]),
      ]);
      return checkoutPreviewSchema.parse(rows[0].result);
    };
    const noHold = async () => {
      const { rows } = await pool.query(`SELECT
        (SELECT count(*)::int FROM commerce_voucher_reservations WHERE voucher_id=$1) AS vouchers,
        (SELECT count(*)::int FROM commerce_stock_reservations WHERE product_id=$2) AS stock,
        (SELECT count(*)::int FROM commerce_quotes WHERE snapshot->'items' @> jsonb_build_array(jsonb_build_object('productId',$2::text))) AS quotes`,
        [voucherId, checkoutProduct]);
      expect(rows[0]).toEqual({ vouchers: 0, stock: 0, quotes: 0 });
    };

    const proposal = await preview();
    expect(proposal).toMatchObject({ subtotalMinor: 160075, deliveryMinor: 0, paymentInstruments: ['mpesa', 'cash'] });
    const voucher = proposal.vouchers.find((candidate) => candidate.id === voucherId)!;
    expect(voucher).toMatchObject({ discountMinor: 15000 });
    expect(voucher.estimatedMiles).toBeGreaterThan(0);
    expect(proposal.vouchers.some((candidate) => candidate.id === inStoreVoucher)).toBe(false);
    await noHold();
    await expect(preview(2)).rejects.toThrow(/PRODUCT_NOT_AVAILABLE/);
    await expect(pool.query("SELECT commerce_checkout_preview($1,$2,'pickup',$3)", [randomUUID(), merchant, JSON.stringify(items)]))
      .rejects.toThrow(/BUYER_IDENTITY_UNAVAILABLE/);

    const payload = { expectedVersion: 0, merchantId: merchant, locationId: location, items,
      fulfilment: { method: 'pickup' }, payment: { timing: 'at_handover', instrument: 'cash' }, voucherId };
    await pool.query('UPDATE commerce_products SET price_minor=170025 WHERE id=$1', [checkoutProduct]);
    await expect(command('buyer', buyer, 'create_request', { ...payload, quoteFingerprint: voucher.quoteFingerprint }))
      .rejects.toThrow(/CHECKOUT_CHANGED/);
    await noHold();

    const fresh = (await preview()).vouchers.find((candidate) => candidate.id === voucherId)!;
    const key = randomUUID();
    const request = { ...payload, quoteFingerprint: fresh.quoteFingerprint };
    let order = (await command('buyer', buyer, 'create_request', request, null, key)).order;
    expect(order).toMatchObject({ agreement: 'requested', rewardMiles: 0, quote: { totalMinor: 155025, discountMinor: 15000 } });
    expect((await command('buyer', buyer, 'create_request', request, null, key))).toMatchObject({ idempotent: true, order: { id: order.id } });
    expect((await preview()).vouchers.some((candidate) => candidate.id === voucherId)).toBe(false);
    expect((await pool.query('SELECT reserved FROM commerce_products WHERE id=$1', [checkoutProduct])).rows[0].reserved).toBe(0);
    order = (await accept(order)).order;
    expect(order.estimatedMiles).toBe(fresh.estimatedMiles);
    order = (await command('merchant', actor, 'mark_pickup_ready', { expectedVersion: order.aggregateVersion },
      order.id, randomUUID(), { pinCiphertext: 'checkout-synthetic-pin-envelope', pinDigest: 'e'.repeat(64), pinKeyId: 'test' })).order;
    order = (await command('merchant', actor, 'acknowledge_cash', { expectedVersion: order.aggregateVersion, collectedMinor: 155025 }, order.id)).order;
    expect(order.rewardMiles).toBe(0);
    order = (await command('buyer', buyer, 'confirm_receipt', { expectedVersion: order.aggregateVersion }, order.id)).order;
    expect(order).toMatchObject({ reward: 'credited', rewardMiles: fresh.estimatedMiles });
    expect((await pool.query('SELECT commerce_process_accounting($1) AS processed', [order.id])).rows[0].processed).toBe(false);
    const credited = await pool.query("SELECT commerce_order_view($1,$2,'buyer') AS order", [order.id, buyer]);
    expect(credited.rows[0].order).toMatchObject({ reward: 'credited', rewardMiles: fresh.estimatedMiles });
    expect((await pool.query("SELECT state FROM commerce_voucher_reservations WHERE voucher_id=$1", [voucherId])).rows[0].state).toBe('redeemed');
  });
});

describe("paired order decisions", () => {
  it("shows previous and revised terms, binds buyer acceptance to the latest revision, and exposes payment instructions after agreement", async () => {
    const sku = randomUUID();
    await pool.query("INSERT INTO commerce_products(id,merchant_id,name,price_minor,publication,on_hand) VALUES($1,$2,'Revision tote',100000,'published',6)", [sku, merchant]);
    const start = (await command("buyer", buyer, "create_request", {
      expectedVersion: 0, merchantId: merchant, items: [{ productId: sku, quantity: 1 }],
      fulfilment: { method: "delivery", address: "Synthetic address" }, payment: { timing: "prepaid", instrument: "mpesa" },
    })).order;
    const scheduleBase = Math.ceil(Date.now() / 60000) * 60000;
    const revise = (order: { id: string; aggregateVersion: number; quoteRevision: number }, deliveryMinor: number, hours = 3, key = randomUUID()) =>
      command("merchant", actor, "revise_quote", {
        expectedVersion: order.aggregateVersion, baseQuoteRevision: order.quoteRevision,
        changes: { items: [{ productId: sku, quantity: 2 }], deliveryMinor,
          dispatchDueAt: new Date(scheduleBase + hours * 3600000).toISOString() },
        reason: "Delivery zone adjusted",
      }, order.id, key);
    await expect(revise(start, 10000, 1)).rejects.toThrow(/REVISION_FULFILMENT_TOO_SOON/);
    const rolledBack = (await pool.query("SELECT quote_revision,merchant_revision_count FROM commerce_orders WHERE id=$1", [start.id])).rows[0];
    expect(rolledBack).toEqual({ quote_revision: 1, merchant_revision_count: 0 });
    expect((await pool.query("SELECT reserved FROM commerce_products WHERE id=$1", [sku])).rows[0].reserved).toBe(0);

    const key = randomUUID();
    const { order: first } = await revise(start, 10000, 3, key);
    expect((await revise(start, 10000, 3, key))).toMatchObject({ idempotent: true, order: { quote: { revisionReason: "Delivery zone adjusted" } } });
    const { order: second } = await revise(first, 12500);
    const projection = (await pool.query("SELECT commerce_order_view($1,$2,'buyer') AS order", [second.id, buyer])).rows[0].order;
    const parsed = commerceOrderResultSchema.parse({ schemaVersion: 1, order: projection }).order;
    expect(parsed.previousQuote).toMatchObject({ deliveryMinor: 10000, totalMinor: 210000 });
    expect(parsed.quote).toMatchObject({ deliveryMinor: 12500, totalMinor: 212500, revisionReason: "Delivery zone adjusted" });
    expect(parsed.quote.items).toMatchObject([{ productId: sku, quantity: 2 }]);
    expect(parsed.quote.paymentInstructions).toBeUndefined();
    expect(parsed.previousQuote?.paymentInstructions).toBeUndefined();
    expect(Date.parse(parsed.deadlines.quote!) - Date.now()).toBeGreaterThan(119 * 60000);
    expect(parsed.allowedActions).toEqual(expect.arrayContaining(["accept_quote", "decline_quote"]));
    const decide = (version: number, revision: number) => command("buyer", buyer, "accept_quote", {
      expectedVersion: version, quoteRevision: revision,
    }, second.id);
    await expect(decide(first.aggregateVersion, first.quoteRevision)).rejects.toThrow(/STALE_VERSION/);
    await expect(decide(second.aggregateVersion, first.quoteRevision)).rejects.toThrow(/STALE_QUOTE/);
    const { order: agreed } = await decide(second.aggregateVersion, second.quoteRevision);
    expect(agreed).toMatchObject({ agreement: "agreed", acceptedQuoteRevision: second.quoteRevision,
      quote: { totalMinor: 212500, paymentInstructions: { till: "123456" } } });
  });

  it("closes a declined proposal, retains a merchant rejection reason, and removes expired decision controls", async () => {
    const initial = (await create()).order;
    const rejected = await command("merchant", actor, "reject_request", {
      expectedVersion: initial.aggregateVersion, reason: "Unavailable today",
    }, initial.id);
    expect(rejected.order).toMatchObject({ agreement: "rejected", rejectionReason: "Unavailable today" });
    const order = (await create()).order;
    const revised = (await command("merchant", actor, "revise_quote", {
      expectedVersion: order.aggregateVersion, baseQuoteRevision: order.quoteRevision,
      changes: { readyDueAt: new Date(Date.now() + 3 * 3600000).toISOString() }, reason: "Pickup moved",
    }, order.id)).order;
    const declined = (await command("buyer", buyer, "decline_quote", {
      expectedVersion: revised.aggregateVersion, quoteRevision: revised.quoteRevision,
    }, order.id)).order;
    expect(declined.agreement).toBe("cancelled");
    expect((await pool.query("SELECT state FROM commerce_stock_reservations WHERE order_id=$1", [order.id])).rows).toEqual([{ state: "released" }]);

    const expired = (await create()).order;
    await pool.query("UPDATE commerce_orders SET response_due_at=now() WHERE id=$1", [expired.id]);
    const merchantView = (await pool.query("SELECT commerce_order_view($1,$2,'merchant') AS order", [expired.id, actor])).rows[0].order;
    expect(merchantView.allowedActions).toEqual([]);
    await expect(accept(expired)).rejects.toThrow(/QUOTE_EXPIRED/);
  });
});

describe('paired order extensions and cancellations', () => {
  it('requires current buyer consent before extending a deadline and preserves the original time', async () => {
    const order = await fulfilmentOrder('delivery');
    const old = order.deadlines.fulfilment;
    const due = new Date(Date.parse(old) + 3 * 3600000).toISOString();
    const propose = (version: number, proposedDueAt: string, reason: string, key = randomUUID(), deadlineType = 'fulfilment') =>
      command('merchant', actor, 'propose_extension', { expectedVersion: version, deadlineType, proposedDueAt, reason }, order.id, key);
    await expect(propose(order.aggregateVersion, old, 'Same deadline')).rejects.toThrow(/INVALID_DEADLINE/);
    await expect(propose(order.aggregateVersion, due, 'Wrong clock', randomUUID(), 'collection')).rejects.toThrow(/ACTION_NOT_ALLOWED/);
    const firstKey = randomUUID();
    const first = (await propose(order.aggregateVersion, due, 'Running late', firstKey)).order;
    expect(first).toMatchObject({ deadlines: { fulfilment: old }, deadlineExtension: { previousDueAt: old, reason: 'Running late', acceptedAt: null } });
    expect((await propose(order.aggregateVersion, due, 'Running late', firstKey)).idempotent).toBe(true);
    const second = (await propose(first.aggregateVersion, due, 'Updated reason')).order;
    expect(second.deadlineExtension.id).not.toBe(first.deadlineExtension.id);
    await expect(command('buyer', buyer, 'accept_extension', { expectedVersion: second.aggregateVersion, extensionId: first.deadlineExtension.id }, order.id)).rejects.toThrow(/EXTENSION_EXPIRED/);
    await expect(command('buyer', actor, 'accept_extension', { expectedVersion: second.aggregateVersion, extensionId: second.deadlineExtension.id }, order.id)).rejects.toThrow(/ACTION_NOT_ALLOWED/);
    const payload = { expectedVersion: second.aggregateVersion, extensionId: second.deadlineExtension.id };
    const key = randomUUID();
    const accepted = (await command('buyer', buyer, 'accept_extension', payload, order.id, key)).order;
    expect(Date.parse(accepted.deadlines.fulfilment)).toBe(Date.parse(due));
    expect(accepted.deadlineExtension).toMatchObject({ previousDueAt: old, acceptedAt: expect.any(String) });
    expect(accepted.allowedActions).not.toContain('accept_extension');
    expect((await command('buyer', buyer, 'accept_extension', payload, order.id, key)).idempotent).toBe(true);
    await startFulfilment(accepted, 'delivery');
    const { rows: [audit] } = await pool.query('SELECT count(*)::int AS count FROM commerce_extensions WHERE order_id=$1 AND accepted_at IS NOT NULL', [order.id]);
    expect(audit.count).toBe(1);
  });

  it('closes a safely unpaid order once, releasing both stock and the voucher hold', async () => {
    const id = randomUUID(), templateId = randomUUID(), voucherId = randomUUID();
    await pool.query("INSERT INTO commerce_products(id,merchant_id,name,price_minor,publication,on_hand) VALUES($1,$2,'Cancellable fixture',100000,'published',1)", [id, merchant]);
    await pool.query("INSERT INTO spend_voucher_templates(id,partner_id,title,voucher_type,discount_kes,lifecycle_state,active,online_eligible,global_cap) VALUES($1,$2,'Cancellation voucher','fixed_off',150,'published',true,true,5)", [templateId, merchant]);
    await pool.query("INSERT INTO issued_vouchers(id,hub_user_id,merchant_id,voucher_template_id,code,status) VALUES($1,$2,$3,$4,$1::uuid::text,'issued')", [voucherId, buyer, merchant, templateId]);
    const request = (await command('buyer', buyer, 'create_request', { expectedVersion: 0, merchantId: merchant, locationId: location,
      items: [{ productId: id, quantity: 1 }], fulfilment: { method: 'pickup' }, payment: { timing: 'at_handover', instrument: 'cash' }, voucherId,
    })).order;
    const order = (await accept(request)).order;
    const key = randomUUID();
    const payload = { expectedVersion: order.aggregateVersion };
    const cancelled = (await command('buyer', buyer, 'cancel', payload, order.id, key)).order;
    expect(cancelled).toMatchObject({ agreement: 'cancelled', refund: 'none', issueState: 'none' });
    expect(cancelled.allowedActions).not.toContain('cancel');
    expect((await command('buyer', buyer, 'cancel', payload, order.id, key)).idempotent).toBe(true);
    const { rows: [stock] } = await pool.query('SELECT on_hand,reserved FROM commerce_products WHERE id=$1', [id]);
    expect(stock).toEqual({ on_hand: 1, reserved: 0 });
    const { rows: [voucher] } = await pool.query('SELECT r.state,v.status FROM commerce_voucher_reservations r JOIN issued_vouchers v ON v.id=r.voucher_id WHERE r.order_id=$1', [order.id]);
    expect(voucher).toEqual({ state: 'released', status: 'issued' });
  });

  it('sends a paid cancellation to admin follow-up and prevents unpaid cancellation after physical pickup', async () => {
    const ready = await startFulfilment(await fulfilmentOrder('pickup'), 'pickup');
    const paid = (await command('merchant', actor, 'acknowledge_cash', { expectedVersion: ready.aggregateVersion, collectedMinor: ready.quote.totalMinor }, ready.id)).order;
    await expect(command('buyer', buyer, 'cancel', { expectedVersion: paid.aggregateVersion }, paid.id)).rejects.toThrow(/PAYMENT_REVIEW_REQUIRED/);
    const key = randomUUID();
    const payload = { expectedVersion: paid.aggregateVersion, reason: 'I am unable to collect' };
    const received = (await command('buyer', buyer, 'request_cancellation', payload, paid.id, key)).order;
    expect(received).toMatchObject({ agreement: 'agreed', payment: 'acknowledged', issueState: 'open',
      issue: { kind: 'cancellation' }, refund: 'none', cancellationReason: payload.reason });
    expect(received.allowedActions).not.toContain('request_cancellation');
    expect((await command('buyer', buyer, 'request_cancellation', payload, paid.id, key)).idempotent).toBe(true);
    await pool.query('SELECT commerce_dispatch_staff_alerts(100)');
    const { rows: alerts } = await pool.query('SELECT DISTINCT audience FROM commerce_staff_alerts WHERE order_id=$1 AND event_type=$2 ORDER BY audience', [paid.id, 'commerce.issue_opened']);
    expect(alerts).toEqual([{ audience: 'admin' }, { audience: 'merchant' }]);
    const other = await startFulfilment(await fulfilmentOrder('pickup'), 'pickup');
    const pickedUp = (await command('buyer', buyer, 'confirm_receipt', { expectedVersion: other.aggregateVersion }, other.id)).order;
    expect(pickedUp.payment).toBe('not_submitted');
    expect(pickedUp.allowedActions).not.toContain('cancel');
    await expect(command('buyer', buyer, 'cancel', { expectedVersion: pickedUp.aggregateVersion }, other.id)).rejects.toThrow(/ACTION_NOT_ALLOWED/);
  });

  it('attaches a cancellation to an existing missing-code issue without dropping the payment claim', async () => {
    const order = await fulfilmentOrder('pickup', 'mpesa');
    const claimed = (await command('buyer', buyer, 'report_payment_sent', {
      expectedVersion: order.aggregateVersion, reason: 'I paid but lost the confirmation code',
    }, order.id)).order;
    expect(claimed).toMatchObject({ issue: { kind: 'payment' }, payment: 'issue_review' });
    expect(claimed.allowedActions).toContain('request_cancellation');
    const key = randomUUID();
    const input = { expectedVersion: claimed.aggregateVersion, reason: 'I cannot collect this order' };
    const cancelled = (await command('buyer', buyer, 'request_cancellation', input, order.id, key)).order;
    expect(cancelled).toMatchObject({ agreement: 'agreed', payment: 'issue_review', issue: { id: claimed.issue.id, kind: 'payment' },
      cancellationReason: input.reason, paymentReport: { reason: 'I paid but lost the confirmation code' } });
    expect(cancelled.allowedActions).not.toContain('request_cancellation');
    expect(getOrderStatus(cancelled, Date.now()).title).toBe('Cancellation under review');
    expect((await command('buyer', buyer, 'request_cancellation', input, order.id, key)).idempotent).toBe(true);
    await pool.query('SELECT commerce_dispatch_staff_alerts(100)');
    const { rows: audiences } = await pool.query(`SELECT DISTINCT audience FROM commerce_staff_alerts
      WHERE order_id=$1 AND event_type='commerce.cancellation_requested' ORDER BY audience`, [order.id]);
    expect(audiences).toEqual([{ audience: 'admin' }, { audience: 'merchant' }]);
  });
});

describe("paired M-Pesa payment flow", () => {
  async function buyerOrder(id: string) {
    const { rows } = await pool.query("SELECT commerce_order_view($1,$2,'buyer') AS order", [id, buyer]);
    return commerceOrderResultSchema.parse({ schemaVersion: 1, order: rows[0].order }).order;
  }

  it("keeps receipt evidence private, requires the exact amount, and permits one corrected code", async () => {
    const { order } = await accept((await create(undefined, "mpesa")).order);
    const submitted = (await command("buyer", buyer, "submit_reference", {
      expectedVersion: order.aggregateVersion, quoteRevision: order.acceptedQuoteRevision, reference: "payfix0001",
    }, order.id)).order;
    const privateView = await buyerOrder(order.id);
    expect(privateView.paymentHistory).toMatchObject([{ lastFour: "0001", state: "submitted", sequence: 1 }]);
    expect(JSON.stringify(privateView)).not.toContain("PAYFIX0001");
    expect(Date.parse(privateView.deadlines.review!) - Date.now()).toBeGreaterThan(29 * 60000);
    const submissionId = (await pool.query("SELECT id FROM commerce_payment_submissions WHERE order_id=$1", [order.id])).rows[0].id;
    const review = { expectedVersion: submitted.aggregateVersion, submissionId };
    await expect(command("merchant", actor, "review_payment", { ...review, decision: "acknowledge",
      confirmedMinor: order.quote.totalMinor - 1 }, order.id)).rejects.toThrow(/PAYMENT_AMOUNT_MISMATCH/);
    expect((await buyerOrder(order.id)).payment).toBe("submitted");

    const correction = (await command("merchant", actor, "review_payment", { ...review, decision: "reject",
      reason: "The code does not match our records" }, order.id)).order;
    const awaitingCorrection = await buyerOrder(order.id);
    expect(awaitingCorrection.payment).toBe("needs_correction");
    expect(awaitingCorrection.paymentHistory?.[0]).toMatchObject({ reason: "The code does not match our records", state: "rejected" });
    expect(awaitingCorrection.deadlines.review).toBeNull();
    const retry = { expectedVersion: correction.aggregateVersion, quoteRevision: order.acceptedQuoteRevision };
    await expect(command("buyer", buyer, "submit_reference", { ...retry, reference: "PAYFIX0001" }, order.id))
      .rejects.toThrow(/PAYMENT_REFERENCE_UNCHANGED/);
    const { order: corrected } = await command("buyer", buyer, "submit_reference", { ...retry, reference: "PAYFIX0002" }, order.id);
    expect((await buyerOrder(order.id)).paymentHistory?.map((entry) => entry.state)).toEqual(["submitted", "rejected"]);
    const correctedId = (await pool.query("SELECT id FROM commerce_payment_submissions WHERE order_id=$1 AND sequence=2", [order.id])).rows[0].id;
    await command("merchant", actor, "review_payment", { expectedVersion: corrected.aggregateVersion,
      submissionId: correctedId, decision: "acknowledge", confirmedMinor: order.quote.totalMinor }, order.id);
    expect(await buyerOrder(order.id)).toMatchObject({ payment: "acknowledged", rewardMiles: 0,
      paymentHistory: [{ sequence: 2, state: "acknowledged" }, { sequence: 1, state: "rejected" }] });
  });

  it("reports a missing code once and gives Ops a timed follow-up", async () => {
    const { order } = await accept((await create(undefined, "mpesa")).order);
    const payload = { expectedVersion: order.aggregateVersion, reason: "Paid at pickup and the confirmation is missing" };
    const key = randomUUID();
    const { order: reported } = await command("buyer", buyer, "report_payment_sent", payload, order.id, key);
    expect(reported).toMatchObject({ payment: "issue_review", paymentReport: { reason: payload.reason } });
    expect(reported.allowedActions).not.toContain("submit_reference");
    expect(reported.allowedActions).not.toContain("cancel");
    expect(Date.parse(reported.deadlines.review) - Date.now()).toBeGreaterThan(29 * 60000);
    expect((await command("buyer", buyer, "report_payment_sent", payload, order.id, key)).idempotent).toBe(true);
    await expect(command("buyer", buyer, "report_payment_sent", { ...payload, expectedVersion: reported.aggregateVersion }, order.id))
      .rejects.toThrow(/ACTION_NOT_ALLOWED/);
    await pool.query("UPDATE commerce_orders SET review_due_at=now()-interval '1 second' WHERE id=$1", [order.id]);
    await pool.query("SELECT commerce_process_deadline($1)", [order.id]);
    expect((await pool.query("SELECT trigger FROM commerce_incidents WHERE order_id=$1 ORDER BY trigger", [order.id])).rows)
      .toEqual([{ trigger: "issue_opened" }, { trigger: "payment_review_overdue" }]);
    expect((await buyerOrder(order.id)).agreement).toBe("agreed");
  });

  it("accepts a late M-Pesa code on the same order after Ops allows it to proceed", async () => {
    const productId = randomUUID();
    await pool.query("INSERT INTO commerce_products(id,merchant_id,name,price_minor,publication,on_hand,delivery) VALUES($1,$2,'Late payment fixture',100000,'published',1,true)", [productId, merchant]);
    const { order: request } = await command("buyer", buyer, "create_request", {
      expectedVersion: 0, merchantId: merchant, items: [{ productId, quantity: 1 }],
      fulfilment: { method: "delivery", address: "Synthetic address" }, payment: { instrument: "mpesa", timing: "prepaid" },
    });
    const { order: agreed } = await command("merchant", actor, "accept_request", {
      expectedVersion: request.aggregateVersion, quoteRevision: request.quoteRevision,
      dispatchDueAt: new Date(Date.now() + 6 * 3600000).toISOString(),
    }, request.id);
    await pool.query("UPDATE commerce_orders SET payment_due_at=now()-interval '1 minute' WHERE id=$1", [agreed.id]);
    const reference = { quoteRevision: agreed.acceptedQuoteRevision, reference: "LATEPAY001" };
    await expect(command("buyer", buyer, "submit_reference", { ...reference, expectedVersion: agreed.aggregateVersion }, agreed.id))
      .rejects.toThrow(/PAYMENT_REVIEW_REQUIRED/);
    const { order: reported } = await command("buyer", buyer, "report_payment_sent", {
      expectedVersion: agreed.aggregateVersion, reason: "I paid and found the original code",
    }, agreed.id);
    await expect(command("buyer", buyer, "submit_reference", { ...reference, expectedVersion: reported.aggregateVersion }, agreed.id))
      .rejects.toThrow(/ACTION_NOT_ALLOWED/);

    const { order: resolved } = await command("admin", pilotAdmin, "decide_appeal", {
      expectedVersion: reported.aggregateVersion, issueId: reported.issue.id, outcome: "proceed", reason: "Let the buyer provide the code",
      accountingOutcome: { reward: "release_if_eligible", restoreVoucher: false },
    }, agreed.id);
    const reopened = await buyerOrder(agreed.id);
    expect(reopened).toMatchObject({ id: agreed.id, payment: "issue_review", issueState: "resolved", rewardMiles: 0 });
    expect(reopened.allowedActions).toContain("submit_reference");
    expect(getOrderStatus(reopened, Date.now()).title).toBe("M-Pesa code needed");
    const payload = { ...reference, expectedVersion: resolved.aggregateVersion };
    const key = randomUUID();
    const { order: submitted } = await command("buyer", buyer, "submit_reference", payload, agreed.id, key);
    expect(await buyerOrder(agreed.id)).toMatchObject({ payment: "submitted", paymentHistory: [{ state: "submitted", sequence: 1 }] });
    expect(Date.parse(submitted.deadlines.review) - Date.now()).toBeGreaterThan(29 * 60000);
    expect((await command("buyer", buyer, "submit_reference", payload, agreed.id, key)).idempotent).toBe(true);
    const { rows: [{ order: merchantOrder }] } = await pool.query("SELECT commerce_order_view($1,$2,'merchant') AS order", [agreed.id, actor]);
    expect(merchantOrder.allowedActions).toContain("review_payment");
    expect(merchantOrder.allowedActions).not.toContain("dispatch");
    const { order: paid } = await command("merchant", actor, "review_payment", {
      expectedVersion: submitted.aggregateVersion, submissionId: merchantOrder.paymentSubmission.id,
      decision: "acknowledge", confirmedMinor: agreed.quote.totalMinor,
    }, agreed.id);
    expect(paid).toMatchObject({ payment: "acknowledged", completedAt: null, rewardMiles: 0 });
    expect(paid.allowedActions).toContain("dispatch");
    const dispatched = await startFulfilment(paid, "delivery");
    const { order: completed } = await command("buyer", buyer, "confirm_receipt", {
      expectedVersion: dispatched.aggregateVersion,
    }, agreed.id);
    expect(completed).toMatchObject({ completedAt: expect.any(String), reward: "credited", rewardMiles: agreed.estimatedMiles });
  });

  it("opens an issue immediately after the corrected code is rejected", async () => {
    let order = (await accept((await create(undefined, "mpesa")).order)).order;
    for (const code of ["PAYESC0001", "PAYESC0002"]) {
      order = (await command("buyer", buyer, "submit_reference", { expectedVersion: order.aggregateVersion,
        quoteRevision: order.acceptedQuoteRevision, reference: code }, order.id)).order;
      const id = (await pool.query("SELECT id FROM commerce_payment_submissions WHERE order_id=$1 AND state='submitted'", [order.id])).rows[0].id;
      order = (await command("merchant", actor, "review_payment", { expectedVersion: order.aggregateVersion,
        submissionId: id, decision: "reject", reason: "Code not found in the merchant record" }, order.id)).order;
    }
    const escalated = await buyerOrder(order.id);
    expect(escalated).toMatchObject({ payment: "issue_review", issueState: "open", deadlines: { review: null }, rewardMiles: 0 });
    expect(escalated.allowedActions).not.toContain("submit_reference");
    expect(getOrderStatus(escalated, Date.now()).title).toBe("Payment issue escalated");
    const admin = await pool.query(`SELECT j.audience FROM commerce_notification_jobs j JOIN commerce_events e ON e.id=j.event_id
      WHERE e.order_id=$1 AND e.event_type='commerce.issue_opened' AND j.audience='admin'`, [order.id]);
    expect(admin.rows).toEqual([{ audience: "admin" }]);
  });

  it("scopes destination changes to merchant owners and preserves the order's destination snapshot", async () => {
    const original = (await accept((await create(undefined, "mpesa")).order)).order;
    const settings = (await pool.query("SELECT updated_at FROM commerce_settings WHERE merchant_id=$1", [merchant])).rows[0];
    const save = (who: string, version: string, destination: Record<string, string>) =>
      pool.query("SELECT commerce_save_payment_destination($1,$2,$3,$4) AS result", [who, merchant, version, destination]);
    const paybill = { paybill: "005001", account: "STUDIO 01", recipientName: "Studio" };
    const version = (await pool.query("SELECT updated_at::text AS version FROM commerce_settings WHERE merchant_id=$1", [merchant])).rows[0].version;
    expect(settings.updated_at).toBeInstanceOf(Date);
    await expect(save(buyer, version, paybill)).rejects.toThrow(/ACTION_NOT_ALLOWED/);
    await expect(save(actor, version, { ...paybill, till: "123456" })).rejects.toThrow(/INVALID_PAYMENT_DESTINATION/);
    expect((await save(actor, version, paybill)).rows[0].result.destination).toMatchObject(paybill);
    await expect(save(actor, version, { till: "555555" })).rejects.toThrow(/STALE_PAYMENT_SETTINGS/);
    expect((await buyerOrder(original.id)).quote.paymentInstructions).toEqual({ till: "123456" });
    const updated = (await accept((await create(undefined, "mpesa")).order)).order;
    expect((await buyerOrder(updated.id)).quote.paymentInstructions).toEqual(paybill);
    await pool.query("UPDATE commerce_settings SET payment_instructions='{}' WHERE merchant_id=$1", [merchant]);
    const preview = await pool.query("SELECT commerce_checkout_preview($1,$2,'pickup',$3) AS result",
      [buyer, merchant, JSON.stringify([{ productId: product, quantity: 1 }])]);
    expect(preview.rows[0].result.paymentInstruments).toEqual(["cash"]);
    await expect(create(undefined, "mpesa")).rejects.toThrow(/PAYMENT_DESTINATION_UNAVAILABLE/);
    await pool.query('UPDATE commerce_settings SET payment_instructions=$1 WHERE merchant_id=$2', [{ till: "123456" }, merchant]);
  });

  it("allows fulfilment with no M-Pesa reference when a voucher covers the full total", async () => {
    const template = randomUUID();
    const voucherId = randomUUID();
    await pool.query(`INSERT INTO spend_voucher_templates(id,partner_id,title,voucher_type,discount_kes,lifecycle_state,active,online_eligible,global_cap)
      VALUES($1,$2,'Full order cover','fixed_off',1000,'published',true,true,10)`, [template, merchant]);
    await pool.query(`INSERT INTO issued_vouchers(id,hub_user_id,merchant_id,voucher_template_id,code,status)
      VALUES($1,$2,$3,$4,$1::uuid::text,'issued')`, [voucherId, buyer, merchant, template]);
    const request = (await command("buyer", buyer, "create_request", {
      expectedVersion: 0, merchantId: merchant, locationId: location, voucherId, items: [{ productId: product, quantity: 1 }],
      fulfilment: { method: "pickup" }, payment: { instrument: "mpesa", timing: "prepaid" },
    })).order;
    const result = (await accept(request)).order;
    expect(result).toMatchObject({ payment: "acknowledged", quote: { totalMinor: 0 }, estimatedMiles: 0, deadlines: { payment: null } });
    expect(result.allowedActions).toContain("mark_pickup_ready");
    const proof = await pool.query("SELECT id FROM commerce_payment_submissions WHERE order_id=$1", [request.id]);
    expect(proof.rowCount).toBe(0);
    expect((await pool.query("SELECT state FROM commerce_voucher_reservations WHERE voucher_id=$1", [voucherId])).rows[0].state).toBe("redeemed");
  });
});

describe('paired refund and appeal flow', () => {
  async function staffAccount(role: 'super_admin' | 'ops_admin') {
    const id = randomUUID();
    await pool.query("INSERT INTO admin_users(id,email,password_hash,role) VALUES($1,$2,'fixture',$3)", [id, `refund-${id}@example.test`, role]);
    return id;
  }

  it('excludes delivery, preserves disputes and reverses spent Miles once after a verified refund', async () => {
    const admin = await staffAccount('super_admin');
    const ops = await staffAccount('ops_admin');
    const buyerId = randomUUID(), productId = randomUUID(), templateId = randomUUID(), voucherId = randomUUID();
    const email = `refund-${buyerId}@example.test`;
    await pool.query('INSERT INTO auth.users(id,email) VALUES($1,$2)', [buyerId,email]);
    const { rows: [{ canonical_id: canonical }] } = await pool.query(`INSERT INTO hub_user_canonicals(hub_user_id,canonical_id)
      SELECT $1,canonical_id FROM identity_links WHERE identity_type='email' AND identity_value=$2
      ON CONFLICT (hub_user_id) DO UPDATE SET hub_user_id=excluded.hub_user_id RETURNING canonical_id`, [buyerId,email]);
    await pool.query("INSERT INTO commerce_products(id,merchant_id,name,price_minor,publication,on_hand) VALUES($1,$2,'Refund fixture',160000,'published',1)", [productId,merchant]);
    await pool.query("INSERT INTO spend_voucher_templates(id,partner_id,title,voucher_type,discount_kes,lifecycle_state,active,online_eligible,global_cap) VALUES($1,$2,'Refund fixture voucher','fixed_off',150,'published',true,true,5)", [templateId,merchant]);
    await pool.query("INSERT INTO issued_vouchers(id,hub_user_id,merchant_id,voucher_template_id,code,status) VALUES($1,$2,$3,$4,$1::uuid::text,'issued')", [voucherId,buyerId,merchant,templateId]);
    const { rows: [{ delivery_minor: priorFee }] } = await pool.query('SELECT delivery_minor FROM commerce_settings WHERE merchant_id=$1', [merchant]);
    await pool.query('UPDATE commerce_settings SET delivery_minor=25000 WHERE merchant_id=$1', [merchant]);
    let order: CommerceOrderView;
    try {
      order = (await command('buyer',buyerId,'create_request',{expectedVersion:0,merchantId:merchant,items:[{productId,quantity:1}],
        fulfilment:{method:'delivery',address:'Synthetic address'},payment:{timing:'at_handover',instrument:'cash'},voucherId})).order;
    } finally {
      await pool.query('UPDATE commerce_settings SET delivery_minor=$2 WHERE merchant_id=$1', [merchant,priorFee]);
    }
    order = (await command('merchant',actor,'accept_request',{expectedVersion:order.aggregateVersion,quoteRevision:order.quoteRevision,
      dispatchDueAt:new Date(Date.now()+3600000).toISOString()},order.id)).order;
    order = await startFulfilment(order,'delivery');
    const run = () => pool.query('SELECT commerce_process_accounting($1) AS processed', [order.id]);
    order = (await command('merchant',actor,'acknowledge_cash',{expectedVersion:order.aggregateVersion,collectedMinor:170000},order.id)).order;
    order = (await command('buyer',buyerId,'confirm_receipt',{expectedVersion:order.aggregateVersion},order.id)).order;
    expect((await run()).rows[0].processed).toBe(false);
    const { rows: [{ credited_miles: miles, version }] } = await pool.query('SELECT credited_miles,version FROM commerce_orders WHERE id=$1', [order.id]);
    expect(miles).toBeGreaterThan(0);
    await pool.query("INSERT INTO miles_ledger(canonical_id,amount,direction,source_type,partner_id,note) VALUES($1,$2,'debit','merchant',$3,'Synthetic spend before refund')", [canonical,miles,merchant]);
    order = (await command('buyer',buyerId,'open_issue',{expectedVersion:version,type:'item_problem',reason:'The item arrived damaged'},order.id)).order;
    const issueId = order.issue?.id;
    expect(issueId).toBeDefined();
    const approve = {expectedVersion:order.aggregateVersion,issueId,outcome:'cancellation_refund_pending',
      reason:'Merchandise refund agreed',accountingOutcome:{reward:'hold',restoreVoucher:false}};
    await expect(command('admin',ops,'decide_appeal',approve,order.id)).rejects.toThrow(/ACTION_NOT_ALLOWED/);
    order = (await command('admin',admin,'decide_appeal',approve,order.id)).order;
    const sentAt = new Date(Date.now()-1000).toISOString();
    const reporting = {expectedVersion:order.aggregateVersion,issueId,reference:'SYNTH-RF-9431',sentAt};
    await expect(command('merchant',actor,'record_refund',{...reporting,refundedMinor:170000},order.id)).rejects.toThrow(/REFUND_AMOUNT_MISMATCH/);
    order = (await command('merchant',actor,'record_refund',{...reporting,refundedMinor:145000},order.id)).order;
    const oldReportId = order.issue?.refundReport?.id;
    expect(oldReportId).toBeDefined();
    const { rows: [{ view }] } = await pool.query("SELECT commerce_order_view($1,$2,'buyer') AS view",[order.id,buyerId]);
    expect(view.issue.refundReport).toMatchObject({ reference:null,referenceLastFour:'9431',amountMinor:145000 });
    order = (await command('buyer',buyerId,'contest_refund',{expectedVersion:order.aggregateVersion,issueId,refundReportId:oldReportId,reason:'The refund did not arrive'},order.id)).order;
    expect(order).toMatchObject({refund:'contested',issueState:'open'});
    expect(order.issue?.messages).toEqual(expect.arrayContaining([expect.objectContaining({author:'buyer',message:'The refund did not arrive'})]));
    expect((await run()).rows[0].processed).toBe(false);
    await pool.query('SELECT commerce_dispatch_staff_alerts(100)');
    const { rows: alerts } = await pool.query("SELECT DISTINCT audience FROM commerce_staff_alerts WHERE order_id=$1 AND event_type='commerce.contest_refund' ORDER BY audience",[order.id]);
    expect(alerts).toEqual([{audience:'admin'},{audience:'merchant'}]);
    const decision = {expectedVersion:order.aggregateVersion,issueId,outcome:'refund_confirmed',reason:'Verified receipt of the merchandise refund',
      accountingOutcome:{reward:'reverse',restoreVoucher:true}};
    const key = randomUUID();
    order = (await command('admin',admin,'decide_appeal',decision,order.id,key)).order;
    expect(order).toMatchObject({refund:'confirmed',issueState:'resolved'});
    expect((await command('admin',admin,'decide_appeal',decision,order.id,key)).idempotent).toBe(true);
    expect((await run()).rows[0].processed).toBe(true);
    expect((await run()).rows[0].processed).toBe(false);
    const { rows: [{ balance }] } = await pool.query('SELECT balance::int FROM user_miles_balance WHERE canonical_id=$1',[canonical]);
    expect(balance).toBe(-miles);
    const { rows: [{ count }] } = await pool.query("SELECT count(*)::int AS count FROM miles_ledger WHERE canonical_id=$1 AND source_type='reversal'",[canonical]);
    expect(count).toBe(1);
    const { rows: [restored] } = await pool.query('SELECT state,restored_voucher_id FROM commerce_voucher_reservations WHERE order_id=$1',[order.id]);
    expect(restored).toMatchObject({state:'restored',restored_voucher_id:expect.any(String)});
    expect((await pool.query('SELECT commerce_order_reconciliation(o) AS reasons FROM commerce_orders o WHERE id=$1',[order.id])).rows[0].reasons).toEqual([]);

    const reconciliation = await pool.connect();
    try {
      await reconciliation.query('BEGIN');
      await reconciliation.query('UPDATE commerce_refund_reports SET amount_minor=amount_minor+25000 WHERE order_id=$1 AND confirmed_at IS NOT NULL',[order.id]);
      await reconciliation.query('UPDATE commerce_voucher_reservations SET restored_voucher_id=NULL WHERE order_id=$1',[order.id]);
      const { rows: [{ report }] } = await reconciliation.query("SELECT commerce_read_reconciliation($1,$2,'voucher') AS report",[ops,merchant]);
      expect(report.orders).toContainEqual(expect.objectContaining({
        id:order.id, reasons:['refund_amount_mismatch','voucher_mismatch'], refundable_minor:145000, reported_refund_minor:170000,
      }));
      expect(JSON.stringify(report)).not.toContain('SYNTH-RF-9431');
    } finally {
      await reconciliation.query('ROLLBACK');
      reconciliation.release();
    }
  });

  it('closes new refund claims at the receipt deadline while allowing an existing case to continue', async () => {
    let order = await startFulfilment(await fulfilmentOrder('pickup'),'pickup');
    order = (await command('buyer',buyer,'confirm_receipt',{expectedVersion:order.aggregateVersion},order.id)).order;
    await pool.query("UPDATE commerce_orders SET refund_request_due_at=now()-interval '1 second' WHERE id=$1",[order.id]);
    for (const type of ['item_problem','non_delivery','refund_not_received']) {
      await expect(command('buyer',buyer,'open_issue',{expectedVersion:order.aggregateVersion,type,reason:'New late report'},order.id)).rejects.toThrow(/REFUND_WINDOW_CLOSED/);
    }
    await pool.query("UPDATE commerce_orders SET refund_request_due_at=now()+interval '1 hour' WHERE id=$1",[order.id]);
    order = (await command('buyer',buyer,'open_issue',{expectedVersion:order.aggregateVersion,type:'item_problem',reason:'Timely report'},order.id)).order;
    const admin = await staffAccount('super_admin');
    await expect(command('admin',admin,'decide_appeal',{expectedVersion:order.aggregateVersion,issueId:order.issue.id,outcome:'cancellation_unpaid',
      reason:'Cannot undo physical handover',accountingOutcome:{reward:'no_award',restoreVoucher:false}},order.id)).rejects.toThrow(/ACTION_NOT_ALLOWED/);
    await pool.query("UPDATE commerce_orders SET refund_request_due_at=now()-interval '1 second' WHERE id=$1",[order.id]);
    order = (await command('merchant',actor,'respond_issue',{expectedVersion:order.aggregateVersion,issueId:order.issue.id,message:'Continuing the existing case'},order.id)).order;
    expect(order.issue.messages).toEqual([expect.objectContaining({author:'merchant',message:'Continuing the existing case'})]);
  });
});

describe('merchant-created quotes and the buyer active order', () => {
  it('binds a one-time code to the buyer, rejects stale prices and applies a voucher only on acceptance', async () => {
    const productId = randomUUID();
    await pool.query("INSERT INTO commerce_products(id,merchant_id,name,price_minor,publication,on_hand) VALUES($1,$2,'Quote fixture',100000,'published',1)", [productId,merchant]);
    const buyerId = randomUUID();
    const email = `quote-${buyerId}@example.test`;
    await pool.query('INSERT INTO auth.users(id,email) VALUES($1,$2)', [buyerId,email]);
    await pool.query("INSERT INTO hub_user_canonicals(hub_user_id,canonical_id) SELECT $1,canonical_id FROM identity_links WHERE identity_type='email' AND identity_value=$2 ON CONFLICT DO NOTHING", [buyerId,email]);
    const previous = await buyerQuoteCode(buyerId);
    const code = await buyerQuoteCode(buyerId);
    expect(code).toMatch(/^[A-F0-9]{16}$/);
    await expect(sendMerchantQuote(previous,productId,100000)).rejects.toThrow(/BUYER_QUOTE_CODE_UNAVAILABLE/);
    await expect(sendMerchantQuote(code,productId,99999)).rejects.toThrow(/CHECKOUT_CHANGED/);
    await expect(sendMerchantQuote(code,productId,100000,randomUUID(),new Date(Date.now()+3600000).toISOString())).rejects.toThrow(/REVISION_FULFILMENT_TOO_SOON/);
    const {rows:[stock]} = await pool.query('SELECT reserved FROM commerce_products WHERE id=$1', [productId]);
    expect(stock.reserved).toBe(0);
    const key = randomUUID(), due = new Date(Date.now()+3*3600000).toISOString();
    const {rows:[{result}]} = await sendMerchantQuote(code,productId,100000,key,due);
    const order = result.order;
    expect(order).toMatchObject({ buyerUserId: buyerId, source:'merchant_quote', agreement:'awaiting_buyer', quote:{totalMinor:100000} });
    expect(JSON.stringify(result)).not.toContain(code);
    const {rows:[{result:replay}]} = await sendMerchantQuote(code,productId,100000,key,due);
    expect(replay).toMatchObject({ idempotent:true, order:{id:order.id} });
    await expect(sendMerchantQuote(code,productId,100000)).rejects.toThrow(/BUYER_QUOTE_CODE_UNAVAILABLE/);
    await expect(pool.query("SELECT commerce_order_view($1,$2,'buyer')",[order.id,buyer])).rejects.toThrow(/ACTION_NOT_ALLOWED/);
    const {rows:[{result:active}]} = await pool.query('SELECT commerce_active_order($1) AS result',[buyerId]);
    expect(active.order.id).toBe(order.id);
    expect(getOrderStatus(active.order,Date.now()).title).toBe('Merchant quote ready');
    await expect(pool.query('SELECT commerce_quote_vouchers($1,$2)',[order.id,buyer])).rejects.toThrow(/ORDER_NOT_FOUND/);

    const templateId = randomUUID(), voucherId = randomUUID();
    await pool.query("INSERT INTO spend_voucher_templates(id,partner_id,title,voucher_type,discount_kes,lifecycle_state,active,online_eligible,global_cap) VALUES($1,$2,'Quote voucher','fixed_off',100,'published',true,true,5)", [templateId,merchant]);
    await pool.query("INSERT INTO issued_vouchers(id,hub_user_id,merchant_id,voucher_template_id,code,status) VALUES($1,$2,$3,$4,$1::uuid::text,'issued')", [voucherId,buyerId,merchant,templateId]);
    const {rows:[{result:preview}]} = await pool.query('SELECT commerce_quote_vouchers($1,$2) AS result',[order.id,buyerId]);
    expect(preview.vouchers).toEqual([{ id:voucherId,title:'Quote voucher',discountMinor:10000 }]);
    expect((await pool.query('SELECT 1 FROM commerce_voucher_reservations WHERE voucher_id=$1',[voucherId])).rowCount).toBe(0);
    const payload = {expectedVersion:order.aggregateVersion,quoteRevision:order.quoteRevision,voucherId,expectedVoucherDiscountMinor:10000};
    await expect(command('buyer',buyerId,'accept_quote',{...payload,expectedVoucherDiscountMinor:20000},order.id)).rejects.toThrow(/CHECKOUT_CHANGED/);
    const agreed = (await command('buyer',buyerId,'accept_quote',payload,order.id)).order;
    expect(agreed).toMatchObject({agreement:'agreed',quote:{totalMinor:90000,discountMinor:10000}});
    expect((await pool.query('SELECT state FROM commerce_voucher_reservations WHERE voucher_id=$1',[voucherId])).rows).toEqual([{state:'held'}]);
  });

  it('expires an unanswered quote and releases its reserved stock', async () => {
    const productId = randomUUID();
    await pool.query("INSERT INTO commerce_products(id,merchant_id,name,price_minor,publication,on_hand) VALUES($1,$2,'Quote expiry fixture',100000,'published',1)", [productId,merchant]);
    const code = await buyerQuoteCode(buyer);
    const {rows:[{result:{order}}]} = await sendMerchantQuote(code,productId,100000);
    expect((await pool.query('SELECT reserved FROM commerce_products WHERE id=$1',[productId])).rows).toEqual([{reserved:1}]);
    await pool.query("UPDATE commerce_orders SET quote_due_at=now()-interval '1 minute' WHERE id=$1",[order.id]);
    await expect(command('buyer',buyer,'accept_quote',{expectedVersion:order.aggregateVersion,quoteRevision:order.quoteRevision},order.id)).rejects.toThrow(/QUOTE_EXPIRED/);
    await pool.query('SELECT commerce_process_deadline($1)',[order.id]);
    expect((await pool.query('SELECT agreement FROM commerce_orders WHERE id=$1',[order.id])).rows).toEqual([{agreement:'expired'}]);
    expect((await pool.query('SELECT reserved FROM commerce_products WHERE id=$1',[productId])).rows).toEqual([{reserved:0}]);
  });
});

describe('pilot admission and operational reconciliation simulation', () => {
  async function staff(role: 'ops_admin' | 'readonly') {
    const id = randomUUID();
    await pool.query("INSERT INTO admin_users(id,email,password_hash,name,role) VALUES($1,$2,'fixture','Pilot operator',$3)",
      [id,`pilot-${id}@example.test`,role]);
    return id;
  }

  async function review(admin: string, area: string | null = null) {
    const { rows: [{ report }] } = await pool.query('SELECT commerce_read_reconciliation($1,$2,$3) AS report',
      [admin,merchant,area]);
    return report;
  }

  it('gates both checkout and quotes and preserves retries, payments, and deadline work after pausing', async () => {
    const quoteProduct = randomUUID();
    await pool.query("INSERT INTO commerce_products(id,merchant_id,name,price_minor,publication,on_hand) VALUES($1,$2,'Pilot quote fixture',100000,'published',2)",[quoteProduct,merchant]);
    const code = await buyerQuoteCode(buyer);
    const quoteKey = randomUUID(), due = new Date(Date.now()+3*3600000).toISOString();
    const requestKey = randomUUID(), request = {
      expectedVersion:0,merchantId:merchant,locationId:location,items:[{productId:quoteProduct,quantity:1}],
      fulfilment:{method:'pickup'},payment:{timing:'at_handover',instrument:'mpesa'},
    };
    const place = (key: string = randomUUID()) => command('buyer',buyer,'create_request',request,null,key);
    const preview = () => pool.query("SELECT commerce_checkout_preview($1,$2,'pickup',$3)",[buyer,merchant,JSON.stringify(request.items)]);
    const pilotVisibility = (id: string) => pool.query('SELECT commerce_is_pilot_merchant($1) AS visible',[id]);
    expect((await pilotVisibility(merchant)).rows).toEqual([{visible:true}]);
    expect((await pilotVisibility(buyer)).rows).toEqual([{visible:false}]);
    const order = (await place(requestKey)).order;
    const active = (await accept(order)).order;
    const ops = await staff('ops_admin');
    await expect(managePilot('admission',null,false,ops)).rejects.toThrow(/ACTION_NOT_ALLOWED/);

    expect((await pool.query("SELECT count(*)::int AS count FROM commerce_pilot_members WHERE subject_type='buyer'")).rows)
      .toEqual([{count:0}]);
    await expect(preview()).resolves.toBeDefined();

    await managePilot('merchant',merchant,false);
    try {
      expect((await pilotVisibility(merchant)).rows).toEqual([{visible:false}]);
      expect((await pool.query("SELECT commerce_catalog_read($1,'shops') AS catalogue",[merchant])).rows[0].catalogue.products).toEqual([]);
      const receipt = await place(requestKey);
      expect(receipt).toMatchObject({idempotent:true,order:{id:order.id}});
      await expect(preview()).rejects.toThrow(/ORDERING_UNAVAILABLE/);
      await expect(place()).rejects.toThrow(/ORDERING_UNAVAILABLE/);
      await expect(sendMerchantQuote(code,quoteProduct,100000,quoteKey,due)).rejects.toThrow(/ORDERING_UNAVAILABLE/);
    } finally {
      await managePilot('merchant',merchant,true);
    }
    const sub = (await pool.query("SELECT id,status FROM partner_subscriptions WHERE partner_id=$1 AND status IN ('active','past_due')",[merchant])).rows[0];
    await pool.query("UPDATE partner_subscriptions SET status='trialing' WHERE id=$1",[sub.id]);
    try {
      await expect(preview()).rejects.toThrow(/ORDERING_UNAVAILABLE/);
      await expect(place()).rejects.toThrow(/ORDERING_UNAVAILABLE/);
    } finally {
      await pool.query('UPDATE partner_subscriptions SET status=$2 WHERE id=$1',[sub.id,sub.status]);
    }

    await command('buyer',buyer,'cancel',{expectedVersion:active.aggregateVersion},active.id);
    const { rows: [{result:{order:quote}}] } = await sendMerchantQuote(code,quoteProduct,100000,quoteKey,due);
    let ongoing = (await accept((await place()).order)).order;
    await managePilot('admission',null,false,pilotAdmin,'Synthetic traffic pause');
    try {
      expect((await pilotVisibility(merchant)).rows).toEqual([{visible:true}]);
      await expect(place()).rejects.toThrow(/ORDERING_UNAVAILABLE/);
      await expect(preview()).rejects.toThrow(/ORDERING_UNAVAILABLE/);
      expect((await sendMerchantQuote(code,quoteProduct,100000,quoteKey,due)).rows[0].result).toMatchObject({idempotent:true,order:{id:quote.id}});
      ongoing = (await command('buyer',buyer,'submit_reference',{expectedVersion:ongoing.aggregateVersion,quoteRevision:ongoing.quoteRevision,reference:'PILOTRECON'},ongoing.id)).order;
      await pool.query("UPDATE commerce_orders SET review_due_at=now()-interval '1 second' WHERE id=$1",[ongoing.id]);
      await pool.query('SELECT commerce_process_deadline($1)',[ongoing.id]);
      const read = await review(ops,'payment');
      expect(read.orders).toContainEqual(expect.objectContaining({id:ongoing.id,payable_minor:100000,reasons:['payment_attention'],incident_id:expect.any(String)}));
      expect(JSON.stringify(read)).not.toContain('PILOTRECON');
      const state = (await pool.query('SELECT commerce_read_pilot($1) AS state',[ops])).rows[0].state;
      expect(state.enabled).toBe(false);
      expect(state.changes[0]).toMatchObject({enabled:false,reason:'Synthetic traffic pause'});
    } finally {
      await managePilot('admission',null,true);
    }
  });

  it('detects stock drift and delayed Miles, creates one assignable follow-up, and clears the Miles signal after settlement', async () => {
    const ops = await staff('ops_admin');
    const readonly = await staff('readonly');
    await expect(review(readonly)).rejects.toThrow(/ACTION_NOT_ALLOWED/);
    await expect(pool.query('SELECT commerce_read_pilot($1)',[readonly])).rejects.toThrow(/ACTION_NOT_ALLOWED/);
    const stock = randomUUID();
    await pool.query("INSERT INTO commerce_products(id,merchant_id,name,price_minor,publication,on_hand,reserved) VALUES($1,$2,'Synthetic stock difference',100000,'published',3,2)",[stock,merchant]);
    expect((await review(ops,'stock')).stock).toContainEqual({id:stock,name:'Synthetic stock difference',merchant:'Commerce',reserved:2,held:0});
    expect((await review(ops,'payment')).stock).toEqual([]);
    await pool.query('UPDATE commerce_products SET reserved=0 WHERE id=$1',[stock]);
    expect((await review(ops,'stock')).stock).not.toContainEqual(expect.objectContaining({id:stock}));

    let order = await startFulfilment(await fulfilmentOrder('pickup'),'pickup');
    order = (await command('buyer',buyer,'confirm_receipt',{expectedVersion:order.aggregateVersion},order.id)).order;
    const reasons = async () => (await pool.query('SELECT commerce_order_reconciliation(o) AS reasons FROM commerce_orders o WHERE id=$1',[order.id])).rows[0].reasons;
    expect(await reasons()).toEqual([]);
    const { rate_snapshot: rateSnapshot } = (await pool.query('SELECT rate_snapshot FROM commerce_orders WHERE id=$1', [order.id])).rows[0];
    const usage = async () => (await pool.query("SELECT miles_issued_current_period FROM partner_subscriptions WHERE partner_id=$1 AND status='active'", [merchant])).rows[0].miles_issued_current_period;
    const before = await usage();
    try {
      await pool.query("UPDATE commerce_orders SET rate_snapshot=jsonb_set(rate_snapshot,'{id}',to_jsonb('invalid fixture rate ID'::text)) WHERE id=$1", [order.id]);
      order = (await command('merchant',actor,'acknowledge_cash',{expectedVersion:order.aggregateVersion,collectedMinor:100000},order.id)).order;
    } finally {
      await pool.query('UPDATE commerce_orders SET rate_snapshot=$2 WHERE id=$1', [order.id, rateSnapshot]);
    }
    expect(order).toMatchObject({ completedAt: expect.any(String), reward: 'pending_credit', rewardMiles: 0 });
    expect(await usage()).toBe(before);
    const { rows: [award] } = await pool.query("SELECT state, attempts, last_error FROM commerce_accounting_effects WHERE order_id=$1 AND effect='award'", [order.id]);
    expect(award).toEqual({ state: 'pending', attempts: 1, last_error: '22P02' });
    expect((await review(ops,'miles')).orders).toContainEqual(expect.objectContaining({id:order.id,reasons:['miles_pending'],incident_id:null}));
    const incident = async () => (await pool.query('SELECT commerce_open_reconciliation_incident($1,$2) AS id',[ops,order.id])).rows[0].id;
    const [a,b] = await Promise.all([incident(),incident()]);
    expect(a).toBe(b);
    await pool.query("SELECT commerce_follow_up_incident($1,$2,'claim',NULL,$3)",[a,ops,randomUUID()]);
    expect((await review(ops,'miles')).orders).toContainEqual(expect.objectContaining({id:order.id,incident_id:a,assigned:true,assigned_to:'Pilot operator'}));
    expect((await pool.query('SELECT commerce_process_accounting($1) AS done',[order.id])).rows[0].done).toBe(true);
    expect(await reasons()).toEqual([]);
    await expect(incident()).rejects.toThrow(/RECONCILIATION_ALREADY_CLEAR/);
    await pool.query('UPDATE commerce_orders SET credited_miles=credited_miles+1 WHERE id=$1',[order.id]);
    expect(await reasons()).toEqual(['miles_credit_mismatch']);
    await pool.query('UPDATE commerce_orders SET credited_miles=credited_miles-1 WHERE id=$1',[order.id]);
  });
});

describe('buyer live order tracking', () => {
  beforeAll(async () => {
    const migration = (name: string) => readFileSync(resolve(REPO_ROOT, 'supabase/migrations', name), 'utf8');
    const preferences = migration('047_web_push_notifications.sql');
    const devices = migration('101_native_push_devices.sql');
    await pool.query(preferences.slice(preferences.indexOf('CREATE TABLE IF NOT EXISTS hub_notification_preferences'),
      preferences.indexOf('DROP TRIGGER IF EXISTS trg_hnp_touch_updated_at')));
    const deviceTable = devices.indexOf('CREATE TABLE IF NOT EXISTS hub_user_devices');
    await pool.query(devices.slice(deviceTable, devices.indexOf('\n);',deviceTable)+3));
    await pool.query(migration('138_hub_order_live_tracking.sql'));
    await pool.query(migration('139_hub_order_tracking_card.sql'));
    await pool.query(migration('140_hub_phone_order_progress.sql'));
  });

  it('projects status privately, leases the latest version once, and ends the same watch at completion', async () => {
    let order = await fulfilmentOrder('delivery');
    const install = randomUUID();
    const read = async (id: string) => (await pool.query('SELECT hub_read_order_tracking($1) AS feed', [id])).rows[0].feed;
    const watch = async (id: string) => (await pool.query('SELECT hub_watch_order_tracking($1,$2,$3,$4,$5) AS ok',
      [id,order.id,install,'android',null])).rows[0].ok;
    const claim = async () => (await pool.query('SELECT hub_claim_order_tracking(true,false) AS jobs')).rows[0].jobs;
    const finish = (job: { claim_id: string; delivery_key: string; snapshot: { ended: boolean } }) =>
      pool.query('SELECT hub_finish_order_tracking($1,$2,$3,false)', [job.claim_id,job.delivery_key,job.snapshot.ended]);

    expect((await read(buyer)).orders).toContainEqual(expect.objectContaining({ id: order.id, phase: 'preparing', promoted: false,
      progress: { method: 'delivery', timing: 'at_handover', confirmed: true, paymentConfirmed: false, handedOver: false, completed: false } }));
    expect((await read(actor)).orders).toEqual([]);
    expect(await watch(actor)).toBe(false);
    expect(await watch(buyer)).toBe(true);
    await pool.query(`INSERT INTO hub_user_devices(hub_user_id,installation_id,platform,expo_push_token)
      VALUES($1,$2,'android',$3)`, [buyer,install,`ExpoPushToken[${install}]`]);
    order = await startFulfilment(order,'delivery');
    const [shipping] = await claim();
    expect(shipping.snapshot).toMatchObject({ id: order.id, phase: 'dispatched', promoted: true, merchantName: 'Commerce',
      progress: { method: 'delivery', timing: 'at_handover', confirmed: true, paymentConfirmed: false, handedOver: false, completed: false } });
    expect(shipping.snapshot).not.toHaveProperty('buyerUserId');
    expect(shipping.snapshot).not.toHaveProperty('quote');
    expect(shipping.snapshot).not.toHaveProperty('storeContacts');
    expect(await claim()).toEqual([]);
    await finish(shipping);
    expect(await claim()).toEqual([]);

    order = (await command('merchant',actor,'acknowledge_cash',{expectedVersion:order.aggregateVersion,collectedMinor:order.quote.totalMinor},order.id)).order;
    order = (await command('buyer',buyer,'confirm_receipt',{expectedVersion:order.aggregateVersion},order.id)).order;
    const [done] = await claim();
    expect(done.snapshot).toMatchObject({ id: order.id, phase: 'completed', ended: true, creditedMiles: order.rewardMiles });
    expect(done.snapshot.version).toBeGreaterThan(shipping.snapshot.version);
    await finish(done);
    expect(await claim()).toEqual([]);
    expect(await watch(buyer)).toBe(false);
  });

  it('uses public contacts for the selected pickup branch with a store-level fallback', async () => {
    const { order } = await create();
    const read = async (userId: string) => (await pool.query('SELECT hub_read_order_tracking($1) AS feed', [userId])).rows[0].feed;
    const phone = '+254700000123';
    const email = 'store@example.test';
    await pool.query(`UPDATE merchant_locations SET public_phone=$1, public_confirmed_at=now() WHERE id=$2`, [phone, location]);
    await pool.query(`INSERT INTO partner_settings(partner_id,directory_status,public_email) VALUES($1,'published',$2)
      ON CONFLICT(partner_id) DO UPDATE SET directory_status='published', public_email=$2`, [merchant, email]);
    try {
      expect((await read(buyer)).orders).toContainEqual(expect.objectContaining({ id: order.id,
        progress: { method: 'pickup', timing: 'at_handover', confirmed: false, paymentConfirmed: false, handedOver: false, completed: false },
        storeContacts: { phone, email, whatsapp: null } }));
      expect((await read(actor)).orders).toEqual([]);
      await pool.query(`UPDATE merchant_locations SET public_confirmed_at=NULL WHERE id=$1`, [location]);
      expect((await read(buyer)).orders).toContainEqual(expect.objectContaining({ id: order.id,
        storeContacts: { phone: null, email, whatsapp: null } }));
    } finally {
      await pool.query(`UPDATE merchant_locations SET public_phone=NULL, public_confirmed_at=NULL WHERE id=$1`, [location]);
      await pool.query(`UPDATE partner_settings SET directory_status='paused', public_email=NULL WHERE partner_id=$1`, [merchant]);
    }
  });
});

describe('catalogue imports and Explore discovery', () => {
  const row = (line: number, price: string, sku: string, method = 'both') => ({
    line, cells: ['Drill mug ' + line, price, '4', method, sku, 'Kitchen', '', 'Hand thrown'],
  });
  async function job(action: string, id: string | null, input = {}, who = actor, shop = merchant) {
    return (await pool.query('SELECT commerce_import($1,$2,$3,$4,$5) AS result', [who,shop,action,id,input])).rows[0].result;
  }
  it('rejects unauthorized imports, duplicate SKUs, formula prefixes and invalid prices without writing products', async () => {
    const data = {filename:'review.csv',rows:[row(2,'1,2O0','BAD'),row(3,'100','BAD'),row(4,'=10+2','FORMULA')]};
    await expect(job('stage',null,data,buyer)).rejects.toThrow(/ACTION_NOT_ALLOWED/);
    const batch = await job('stage',null,data);
    expect(batch.rows[0].errors).toHaveLength(2);
    expect(batch.rows[1].errors.join()).toMatch(/SKU/);
    expect(batch.rows[2].errors.join()).toMatch(/formula/);
    await expect(job('read',batch.id,{},actor,randomUUID())).rejects.toThrow(/ACTION_NOT_ALLOWED/);
    await expect(job('commit',batch.id,{version:1,lines:[2]})).rejects.toThrow(/INVALID_IMPORT/);
    expect((await job('read',batch.id)).rows[0].product).toBeNull();
  });

  it('defaults blank stock and lead time to one ready unit without changing explicit stock or prep times', async () => {
    const batch = await job('stage', null, { filename: 'ready.csv', rows: [
      { line: 2, cells: ['Default ready stock', '100', '', 'both', '', '', '', ''] },
      { line: 3, cells: ['Sold out', '100', '0', 'pickup', '', '', '', ''] },
      { line: 4, cells: ['Ready stock', '100', '8', 'both', '', '', '', ''] },
      { line: 5, cells: ['Made to order', '100', '', 'both', '', '', '90', ''] },
      { line: 6, cells: ['Conflicting stock', '100', '3', 'both', '', '', '90', ''] },
    ] });
    expect(batch.rows[0]).toMatchObject({ errors: [], defaultStock: 1, product: null });
    expect(batch.rows[0].cells[2]).toBe('');
    expect(batch.rows[4].errors).toContain('For made to order, leave stock blank and enter lead minutes.');

    const result = await job('commit', batch.id, { version: batch.version, lines: [2, 3, 4, 5] });
    expect(result.rows.map((item: { product: object | null }) => item.product)).toEqual([
      expect.objectContaining({ publication: 'draft', availability: 'tracked', on_hand: 1, lead_time_minutes: null, sku: null }),
      expect.objectContaining({ availability: 'tracked', on_hand: 0, lead_time_minutes: null }),
      expect.objectContaining({ availability: 'tracked', on_hand: 8, lead_time_minutes: null }),
      expect.objectContaining({ availability: 'made_to_order', on_hand: 0, lead_time_minutes: 90 }),
      null,
    ]);
  });

  it('reviews and imports whole stock stored with a decimal suffix while rejecting fractions', async () => {
    const batch = await job('stage', null, { filename: 'excel-stock.csv', rows: [
      { line: 2, cells: ['Whole stock', '100.25', '12.0', 'both', '0007', '', '', ''] },
      { line: 3, cells: ['Sold out', '100', '0.00', 'both', '', '', '', ''] },
      { line: 4, cells: ['Fractional stock', '100', '12.50', 'both', '', '', '', ''] },
      { line: 5, cells: ['Excess stock', '100', '1000001.0', 'both', '', '', '', ''] },
    ] });
    const reopened = await job('read', batch.id, {});
    expect(reopened.rows[0]).toMatchObject({ cells: ['Whole stock', '100.25', '12', 'both', '0007', '', '', ''], errors: [] });
    expect(reopened.rows[1]).toMatchObject({ cells: ['Sold out', '100', '0', 'both', '', '', '', ''], errors: [] });
    expect(reopened.rows[2].errors).toContain('Enter stock as a whole number.');
    expect(reopened.rows[3].errors).toContain('Stock exceeds 1,000,000.');
    await expect(job('commit', batch.id, { version: batch.version, lines: [4] })).rejects.toThrow(/INVALID_IMPORT/);

    const imported = await job('commit', batch.id, { version: batch.version, lines: [2, 3] });
    expect(imported.rows[0].product).toMatchObject({ publication: 'draft', on_hand: 12, price_minor: 10025, sku: '0007' });
    expect(imported.rows[1].product).toMatchObject({ publication: 'draft', on_hand: 0 });
  });

  it('resumes partial imports, serializes duplicate commits, catches stale edits and publishes only selected photo drafts', async () => {
    const data = {filename:'mugs.xlsx',rows:[row(2,'850.75','DRILL-D','delivery'),row(3,'1O00','DRILL-P','pickup'),
      {line:4,cells:['Drill mug 4','999','','both','DRILL-M','Kitchen','180','']} ]};
    const batch = await job('stage',null,data);
    const [first,retry] = await Promise.all([1,2].map(() => job('commit',batch.id,{version:1,lines:[2,4]})));
    expect(first).toEqual(retry);
    expect(first.rows[0].product).toMatchObject({publication:'draft',price_minor:85075,category:'general',browse_category:'Kitchen'});
    expect(first.rows[2].product).toMatchObject({availability:'made_to_order',lead_time_minutes:180});
    expect((await job('stage',null,data)).id).toEqual(batch.id);
    const fix = {line:3,cells:row(3,'1000','DRILL-P','pickup').cells};
    await expect(job('correct',batch.id,{...fix,version:1})).rejects.toThrow(/STALE_IMPORT/);
    const corrected = await job('correct',batch.id,{...fix,version:first.version});
    expect(corrected.rows[1].errors).toEqual([]);
    const saved = await job('commit',batch.id,{version:corrected.version,lines:[3]});
    const products = saved.rows.map(({product}: {product:{id:string;version:number}}) => ({id:product.id,version:product.version}));
    await expect(job('publish',batch.id,{products})).rejects.toThrow(/PHOTO_REQUIRED/);
    for(const {id} of products.slice(0,2)) {
      const cover = randomUUID();
      await pool.query("INSERT INTO storage.objects(bucket_id,name) VALUES ('commerce-product-photos',$1)",[merchant+'/'+id+'/'+cover+'.webp']);
      await pool.query('UPDATE commerce_products SET photo_id=$1,version=version+1 WHERE id=$2',[cover,id]);
    }
    await expect(job('publish',batch.id,{products:products.slice(0,2)})).rejects.toThrow(/STALE_IMPORT/);
    products[0].version++; products[1].version++;
    await expect(job('publish',batch.id,{products})).rejects.toThrow(/PHOTO_REQUIRED/);
    expect((await job('read',batch.id)).rows[0].product.publication).toBe('draft');
    const published = await job('publish',batch.id,{products:products.slice(0,2)});
    expect(published.rows.map((r: any) => r.product.publication)).toEqual(['published','published','draft']);
    expect((await pool.query("SELECT count(*)::int n FROM commerce_products WHERE merchant_id=$1 AND sku LIKE 'DRILL-%'",[merchant])).rows[0].n).toBe(3);
    const browse = async (method='all',cursor:string|null=null,who=buyer,q='DRILL mug',category='Kitchen') => {
      const response = await pool.query('SELECT commerce_discover_products($1,$2,$3,$4,$5,1) AS page',[who,q,method,category,cursor]);
      return discoveryPageSchema.parse(response.rows[0].page);
    };
    await pool.query("INSERT INTO partner_settings(partner_id,directory_status) VALUES($1,'published') ON CONFLICT(partner_id) DO UPDATE SET directory_status='published'",[merchant]);
    const page = await browse();
    expect(page.total).toBe(2);
    expect(page.nextCursor).toBeTruthy();
    const second = await browse('all',page.nextCursor);
    expect(second.nextCursor).toBeNull();
    expect(second.products[0].id).not.toEqual(page.products[0].id);
    expect((await browse('delivery')).products[0]).toMatchObject({id:products[0].id,merchantId:merchant,priceMinor:85075});
    expect((await browse('pickup',null,buyer,'commerce')).products[0].id).toBe(products[1].id);
    expect((await browse('all',null,buyer,'%')).total).toBe(0);
    expect((await browse('all',null,actor)).total).toBe(2);
    expect((await browse('all',null,randomUUID())).total).toBe(0);
    await pool.query('UPDATE commerce_products SET reserved=on_hand WHERE id=$1',[products[0].id]);
    expect((await browse('delivery')).total).toBe(0);
    await pool.query('UPDATE commerce_products SET reserved=0 WHERE id=$1',[products[0].id]);
    await managePilot('merchant',merchant,false);
    try { expect((await browse()).total).toBe(0); } finally { await managePilot('merchant',merchant,true); }
    await pool.query("UPDATE partner_settings SET directory_status='paused' WHERE partner_id=$1",[merchant]);
    expect((await browse()).total).toBe(0);
  });
});

describe("variant inventory and merchant gallery", () => {
  const details = { name: "Highland coffee", availability: "tracked", onHand: 1, priceMinor: 20000, pickup: true, delivery: false };
  const save = (id: string, version: number, changes: object, action = "publish") =>
    pool.query("SELECT commerce_save_catalogue_product($1,$2,$3,$4,$5,$6,null)", [actor,merchant,id,version,action,{...details,...changes}]);
  const gallery = async (action: string, id: string | null, title = "Coffee", user = actor) =>
    (await pool.query("SELECT commerce_gallery($1,$2,$3,$4,$5,0) AS result", [user,merchant,action,id,title])).rows[0].result;
  const addPhoto = async () => {
    const id = randomUUID();
    await pool.query("INSERT INTO storage.objects(bucket_id,name) VALUES('commerce-product-photos',$1)", [merchant + "/gallery/" + id + ".webp"]);
    await gallery("add",id);
    return id;
  };
  const read = async (id: string) => (await pool.query("SELECT commerce_catalog_read($1,'products')->'product' AS product",[id])).rows[0].product;
  const image = async (id: string, photo: string | null) =>
    (await pool.query("SELECT commerce_catalog_image($1,$2) AS path",[id,photo])).rows[0].path;

  it("keeps photos private until attached, shares and reorders them, and archives only unused photos", async () => {
    const id = randomUUID(), other = randomUUID(), a = await addPhoto(), b = await addPhoto();
    await expect(gallery("list",null,"",buyer)).rejects.toThrow(/ACTION_NOT_ALLOWED/);
    await expect(gallery("add",randomUUID())).rejects.toThrow(/PHOTO_UNAVAILABLE/);
    const foreignMerchant = randomUUID(), foreignPhoto = randomUUID();
    await pool.query("INSERT INTO partners(id,name,slug,type,status) VALUES($1::uuid,'Other shop','other-'||$1::text,'merchant','active')",[foreignMerchant]);
    await pool.query("INSERT INTO commerce_gallery_photos(id,merchant_id,storage_key,title) VALUES($1,$2,$3,'Private')",
      [foreignPhoto,foreignMerchant,foreignMerchant + "/gallery/" + foreignPhoto + ".webp"]);
    await expect(gallery("key",foreignPhoto)).rejects.toThrow(/PHOTO_UNAVAILABLE/);
    await expect(save(id,0,{photoIds:[a,foreignPhoto]})).rejects.toThrow(/PHOTO_UNAVAILABLE/);
    await save(id,0,{photoIds:[a,b]},"save");
    expect(await image(id,b)).toBeNull();
    await expect(save(id,1,{photoIds:[b,b]})).rejects.toThrow(/PHOTO_UNAVAILABLE/);
    await expect(save(id,1,{photoIds:Array(9).fill(b)})).rejects.toThrow(/INVALID_PHOTO/);
    await save(id,1,{photoIds:[b,a]});
    await save(other,0,{photoIds:[b]});
    expect((await read(id)).photo_ids).toEqual([b,a]);
    expect(await image(id,null)).toBe(merchant + "/gallery/" + b + ".webp");
    expect(await image(id,a)).toBe(merchant + "/gallery/" + a + ".webp");
    expect(await image(other,a)).toBeNull();
    await gallery("rename",b,"Shared cover");
    expect(await gallery("list",null,"shared")).toMatchObject([{id:b,uses:2,title:"Shared cover"}]);
    await expect(gallery("archive",b)).rejects.toThrow(/PHOTO_IN_USE/);
    await expect(save(id,1,{photoIds:[a]})).rejects.toThrow(/STALE_PRODUCT/);
    await save(id,2,{photoIds:[b]});
    expect(await image(id,a)).toBeNull();
    await gallery("archive",a);
    await expect(save(id,3,{photoIds:[a]})).rejects.toThrow(/PHOTO_UNAVAILABLE/);
    await gallery("restore",a);
    await save(id,3,{photoIds:[a]});
    await save(id,4,{},"unpublish");
    expect(await image(id,a)).toBeNull();
  });

  it("prices two sizes separately, protects held units, and consumes the exact options on completion", async () => {
    const productId = randomUUID(), photoIds = [await addPhoto()];
    const small = {id:randomUUID(),label:"250 g",sku:"COF-250",priceMinor:40000,onHand:2};
    const large = {id:randomUUID(),label:"500 g",priceMinor:70000,onHand:4};
    const variants = [small,large];
    await expect(save(productId,0,{photoIds,variants:[small,small]})).rejects.toThrow(/INVALID_VARIANT/);
    await expect(save(productId,0,{photoIds,variants,availability:"made_to_order"})).rejects.toThrow(/INVALID_VARIANT/);
    await save(productId,0,{photoIds,variants});
    expect((await read(productId)).variants).toEqual(variants.map(({id,label,priceMinor})=>({id,label,priceMinor,available:true})));
    const items = [{productId,variantId:small.id,quantity:2},{productId,variantId:large.id,quantity:1}];
    const preview = async (lines: object[]) => (await pool.query("SELECT commerce_checkout_preview($1,$2,'pickup',$3) AS result",
      [buyer,merchant,JSON.stringify(lines)])).rows[0].result;
    await expect(preview([{productId,quantity:1}])).rejects.toThrow(/PRODUCT_NOT_AVAILABLE/);
    await expect(preview([{...items[0],productId:product}])).rejects.toThrow(/PRODUCT_NOT_AVAILABLE/);
    await expect(preview([{...items[0],quantity:3}])).rejects.toThrow(/PRODUCT_NOT_AVAILABLE/);
    await expect(preview([items[0],items[0]])).rejects.toThrow(/DUPLICATE_PRODUCT/);
    expect(await preview(items)).toMatchObject({subtotalMinor:150000,items:[{variantId:small.id,variantLabel:small.label},{variantId:large.id}]});
    const request = (await create(items)).order;
    const accepted = (await accept(request)).order;
    const stock = async () => (await pool.query("SELECT on_hand,reserved FROM commerce_product_variants WHERE product_id=$1 ORDER BY position",[productId])).rows;
    expect(await stock()).toEqual([{on_hand:2,reserved:2},{on_hand:4,reserved:1}]);
    expect(await read(productId)).toMatchObject({price_minor:70000,variants:[{available:false},{available:true}]});
    await expect(save(productId,1,{variants:[large]})).rejects.toThrow(/STOCK_RESERVED/);
    await expect(save(productId,1,{variants:[{...small,onHand:1},large]})).rejects.toThrow(/STOCK_RESERVED/);
    await expect(save(productId,1,{variants:[{...small,label:"50 g"},large]})).rejects.toThrow(/STOCK_RESERVED/);
    await save(productId,1,{variants:[small,{...large,priceMinor:80000}]});
    const ready = await startFulfilment(accepted,"pickup");
    const result = await command("buyer",buyer,"confirm_receipt",{expectedVersion:ready.aggregateVersion},ready.id);
    expect(result.order.quote.totalMinor).toBe(150000);
    expect(await stock()).toEqual([{on_hand:0,reserved:0},{on_hand:3,reserved:0}]);
  });

  it("serializes competing holds for the last unit without borrowing from another size", async () => {
    const productId = randomUUID();
    const variants = [1,2].map(i=>({id:randomUUID(),label:i+" pack",priceMinor:i*30000,onHand:i}));
    await save(productId,0,{photoIds:[await addPhoto()],variants});
    const items = [{productId,variantId:variants[0].id,quantity:1}];
    const requests = await Promise.all([create(items), create(items)]);
    const attempts = await Promise.allSettled(requests.map(({order})=>accept(order)));
    expect(attempts.filter(result=>result.status==="fulfilled")).toHaveLength(1);
    expect(attempts.filter(result=>result.status==="rejected")).toMatchObject([{reason:expect.objectContaining({message:"STOCK_CONFLICT"})}]);
    const {rows} = await pool.query("SELECT reserved FROM commerce_product_variants WHERE product_id=$1 ORDER BY position",[productId]);
    expect(rows).toEqual([{reserved:1},{reserved:0}]);
  });

  it("releases both option holds when a buyer declines a merchant quote", async () => {
    const productId = randomUUID();
    const variants = [1,2].map(i=>({id:randomUUID(),label:i+" kg",priceMinor:i*35000,onHand:3}));
    await save(productId,0,{photoIds:[await addPhoto()],variants});
    const items = variants.map(v=>({productId,variantId:v.id,quantity:1,expectedPriceMinor:v.priceMinor}));
    const { rows } = await pool.query("SELECT commerce_create_quote_for_code($1,$2,$3,$4) AS result",[actor,merchant,randomUUID(),{
      schemaVersion:1,expectedVersion:0,buyerCode:await buyerQuoteCode(buyer),expectedDeliveryMinor:0,locationId:location,
      items,fulfilment:{method:"pickup"},payment:{timing:"at_handover",instrument:"cash"},readyDueAt:new Date(Date.now()+10800000).toISOString(),
    }]);
    const {order} = rows[0].result;
    const holds = async () => (await pool.query("SELECT reserved FROM commerce_product_variants WHERE product_id=$1",[productId])).rows;
    expect(await holds()).toEqual([{reserved:1},{reserved:1}]);
    await command("buyer",buyer,"decline_quote",{expectedVersion:order.aggregateVersion,quoteRevision:order.quoteRevision},order.id);
    expect(await holds()).toEqual([{reserved:0},{reserved:0}]);
  });
});
