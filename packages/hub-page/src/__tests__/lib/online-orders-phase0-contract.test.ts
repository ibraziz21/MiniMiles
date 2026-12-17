/** Fixed cross-repository fixtures; these do not implement or prove the future order engine. */
import { describe, expect, it } from "vitest";
import { readFileSync } from "fs";
import { resolve } from "path";
import { canonicalRequestString, verifyNotificationEventRequest } from "@/lib/notifications/eventSignature";
const f = JSON.parse(readFileSync(resolve(__dirname, "../../../../../docs/fixtures/online-orders-v1.json"), "utf8"));
describe("online orders Phase 0 shared fixtures", () => {
  it("keeps retained delivery out of the whole-merchandise refund and reward basis", () => {
    const n = f.financials;
    expect(n.subtotalMinor - n.discountMinor).toBe(n.merchandisePaidMinor);
    expect(n.merchandisePaidMinor + n.deliveryMinor).toBe(n.totalMinor);
    expect(n.refundableMinor).toBe(n.merchandisePaidMinor);
    expect(n.rewardBasisMinor).toBe(n.merchandisePaidMinor);
  });
  it("fixes elapsed clock boundary examples", () => {
    const c=f.clocks;
    expect(Date.parse(c.merchantResponseDueAt)-Date.parse(c.requestCreatedAt)).toBe(30*60*1000);
    expect(Date.parse(c.buyerResponseDueAt)-Date.parse(c.quoteSentAt)).toBe(2*60*60*1000);
    expect(Date.parse(c.refundRequestDueAt)-Date.parse(c.receiptConfirmedAt)).toBe(168*60*60*1000);
  });
  it("shares the existing transport canonicalization and fixed commerce HMAC vector", () => {
    const v=f.notificationSignatureVector;
    expect(canonicalRequestString(v)).toBe(v.canonical);
    expect(verifyNotificationEventRequest({keys:new Map([[v.keyId,v.secret]]),headers:{'x-akiba-key-id':v.keyId,'x-akiba-timestamp':String(v.timestamp),'x-akiba-request-id':v.requestId,'x-akiba-signature':v.signature},method:v.method,path:v.path,body:v.body,now:v.timestamp}).ok).toBe(true);
    expect(verifyNotificationEventRequest({keys:new Map([[v.keyId,v.secret]]),headers:{'x-akiba-key-id':v.keyId,'x-akiba-timestamp':String(v.timestamp),'x-akiba-request-id':v.requestId,'x-akiba-signature':v.signature},method:v.method,path:v.path,body:v.body+' ',now:v.timestamp}).ok).toBe(false);
  });
});
