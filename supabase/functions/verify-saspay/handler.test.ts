import assert from "node:assert/strict";
import type { ActivatePlanArgs } from "../_shared/billing.ts";
import type { CheckoutSession } from "../_shared/saspay.ts";
import { handleVerify, type VerifyDeps } from "./handler.ts";

const USER = "aaaaaaaa-0000-0000-0000-00000000000a";
const REF = "33333333-3333-4333-8333-333333333333";
const SID = "22222222-2222-4222-8222-222222222222";
const TX = "11111111-1111-4111-8111-111111111111";
const ENV: Record<string, string> = { SASPAY_SECRET_KEY: "sk_test_abc", SASPAY_ALLOW_SANDBOX: "true", ALLOWED_ORIGINS: "https://das.example.com" };

const SESSION: CheckoutSession = {
  id: REF, userId: USER, provider: "saspay-sandbox", providerSessionId: SID,
  plan: "premium", amount: 17900, currency: "XOF", status: "pending", transactionId: null,
};
const PAID_STATE = { status: "PAID", transaction_id: TX, transaction_status: "SUCCESS" };
const OK_PAYMENT = { status: "SUCCESS", requested_amount: "17900.00", currency: "XOF" };

type Over = Omit<Partial<VerifyDeps>, "env"> & {
  env?: Record<string, string>;
  state?: unknown;
  payment?: unknown;
  stateStatus?: number;
  paymentStatus?: number;
};

function setup(over: Over = {}) {
  const calls: ActivatePlanArgs[] = [];
  const urls: string[] = [];
  const marked: [string, string][] = [];
  const lookups: [string, string | null][] = [];
  const envelope = (data: unknown, status = 200) => new Response(JSON.stringify({ success: true, data, code: status }), { status });
  const deps: VerifyDeps = {
    env: (k) => (over.env ?? ENV)[k],
    fetch: ((url: string | URL | Request) => {
      const u = String(url);
      urls.push(u);
      if (u.includes("/checkout-sessions/")) return Promise.resolve(envelope(over.state ?? PAID_STATE, over.stateStatus ?? 200));
      return Promise.resolve(envelope(over.payment ?? OK_PAYMENT, over.paymentStatus ?? 200));
    }) as typeof fetch,
    getUserId: over.getUserId ?? (() => Promise.resolve(USER)),
    allowAttempt: over.allowAttempt ?? (() => Promise.resolve(true)),
    findSession: over.findSession ?? ((u, ref) => { lookups.push([u, ref]); return Promise.resolve(SESSION); }),
    markPaid: over.markPaid ?? ((id, tx) => { marked.push([id, tx]); return Promise.resolve({ error: null }); }),
    activatePlan: over.activatePlan ?? ((a) => { calls.push(a); return Promise.resolve({ expiresAt: "2026-12-05T00:00:00Z", error: null }); }),
  };
  return { deps, calls, urls, marked, lookups };
}
const post = (body: unknown = { session: REF }, headers: Record<string, string> = { Authorization: "Bearer t" }) =>
  new Request("https://f/verify", { method: "POST", headers: { "Content-Type": "application/json", ...headers }, body: JSON.stringify(body) });
const err = async (r: Response) => (await r.json()).error;

Deno.test("paiement valide : Premium activé avec le montant relu chez SasPay", async () => {
  const { deps, calls, urls, marked, lookups } = setup();
  const res = await handleVerify(post(), deps);
  assert.equal(res.status, 200);
  assert.deepEqual(await res.json(), { verified: true, plan: "premium", expires_at: "2026-12-05T00:00:00Z" });
  assert.deepEqual(calls, [{ userId: USER, plan: "premium", provider: "saspay-sandbox", transactionId: TX, amount: 17900, method: "online" }]);
  assert.deepEqual(marked, [[REF, TX]]);
  assert.deepEqual(lookups, [[USER, REF]]);
  assert.equal(urls[0], `https://sandbox-api.saspay.me/api/v1/checkout-sessions/${SID}/status/`);
  assert.equal(urls[1], `https://sandbox-api.saspay.me/api/v1/payments/${TX}/verify/`);
});

Deno.test("sans référence : cherche la dernière session non payée de l'utilisateur", async () => {
  const { deps, lookups } = setup();
  assert.equal((await handleVerify(post({}), deps)).status, 200);
  assert.deepEqual(lookups, [[USER, null]]);
});

Deno.test("ATTAQUE: le client ne peut ni choisir son plan ni imposer un montant ou une transaction", async () => {
  const { deps, calls } = setup();
  const res = await handleVerify(post({ session: REF, plan: "enterprise", amount: 1, transactionId: "pwn-0001", userId: "autre" }), deps);
  assert.equal(res.status, 200);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].plan, "premium");
  assert.equal(calls[0].userId, USER);
  assert.equal(calls[0].transactionId, TX);
  assert.equal(calls[0].amount, 17900);
});

Deno.test("ATTAQUE: session d'un autre compte ou inexistante => 404, SasPay jamais appelé, aucun plan", async () => {
  const { deps, calls, urls } = setup({ findSession: () => Promise.resolve(null) });
  const res = await handleVerify(post(), deps);
  assert.equal(res.status, 404);
  assert.equal(await err(res), "unknown_session");
  assert.equal(urls.length + calls.length, 0);
});

Deno.test("référence invalide => 400 ; corps illisible => 400", async () => {
  const { deps, urls } = setup();
  for (const bad of ["../x", 12, "pas-un-uuid", {}]) {
    assert.equal((await handleVerify(post({ session: bad }), deps)).status, 400, JSON.stringify(bad));
  }
  const raw = new Request("https://f/v", { method: "POST", headers: { Authorization: "Bearer t" }, body: "pas du json" });
  assert.equal((await handleVerify(raw, deps)).status, 400);
  assert.equal(urls.length, 0);
});

Deno.test("sans jeton valide : 401, rien n'est lu ni appelé", async () => {
  const a = setup();
  assert.equal((await handleVerify(post({ session: REF }, {}), a.deps)).status, 401);
  const b = setup({ getUserId: () => Promise.resolve(null) });
  assert.equal((await handleVerify(post(), b.deps)).status, 401);
  assert.equal(a.urls.length + b.urls.length + a.lookups.length + b.lookups.length, 0);
});

Deno.test("paiement pas encore effectué ou en attente de confirmation => 202 payment_pending", async () => {
  const noTx = setup({ state: { status: "PENDING", transaction_id: null, transaction_status: null } });
  const r1 = await handleVerify(post(), noTx.deps);
  assert.equal(r1.status, 202);
  assert.equal(await err(r1), "payment_pending");

  const pending = setup({ state: { status: "PENDING", transaction_id: TX, transaction_status: "PENDING" }, payment: { ...OK_PAYMENT, status: "PENDING" } });
  const r2 = await handleVerify(post(), pending.deps);
  assert.equal(r2.status, 202);
  assert.equal(noTx.calls.length + pending.calls.length, 0);
});

Deno.test("paiement échoué, annulé ou session expirée => 400 payment_not_successful", async () => {
  const failed = setup({
    state: { status: "PENDING", transaction_id: TX, transaction_status: "FAILED" },
    payment: { ...OK_PAYMENT, status: "FAILED" },
  });
  const r1 = await handleVerify(post(), failed.deps);
  assert.equal(r1.status, 400);
  assert.equal(await err(r1), "payment_not_successful");

  const expired = setup({ state: { status: "EXPIRED", transaction_id: null, transaction_status: null } });
  const r2 = await handleVerify(post(), expired.deps);
  assert.equal(r2.status, 400);
  assert.equal(await err(r2), "payment_not_successful");
  assert.equal(failed.calls.length + expired.calls.length, 0);
});

Deno.test("ATTAQUE: la session semble payée mais la vérification du paiement dit FAILED => rien activé", async () => {
  const { deps, calls } = setup({ payment: { ...OK_PAYMENT, status: "FAILED" } });
  const r = await handleVerify(post(), deps);
  assert.equal(r.status, 400);
  assert.equal(calls.length, 0);
});

Deno.test("ATTAQUE: montant ou devise différents de ceux demandés => 400 amount_mismatch, rien activé", async () => {
  for (const payment of [
    { ...OK_PAYMENT, requested_amount: "100.00" },
    { ...OK_PAYMENT, requested_amount: "179000.00" },
    { ...OK_PAYMENT, currency: "XAF" },
  ]) {
    const { deps, calls, marked } = setup({ payment });
    const r = await handleVerify(post(), deps);
    assert.equal(r.status, 400);
    assert.equal(await err(r), "amount_mismatch");
    assert.equal(calls.length + marked.length, 0);
  }
});

Deno.test("session créée en test mais vérifiée avec une clé de production => 409, SasPay jamais appelé", async () => {
  const { deps, urls, calls } = setup({ env: { ...ENV, SASPAY_SECRET_KEY: "sk_live_abc" } });
  const r = await handleVerify(post(), deps);
  assert.equal(r.status, 409);
  assert.equal(await err(r), "provider_mismatch");
  assert.equal(urls.length + calls.length, 0);
});

Deno.test("transaction déjà attribuée à un autre compte => 409 already_used", async () => {
  const { deps } = setup({ activatePlan: () => Promise.resolve({ expiresAt: null, error: "transaction_already_used" }) });
  const r = await handleVerify(post(), deps);
  assert.equal(r.status, 409);
  assert.equal(await err(r), "already_used");
});

Deno.test("échec d'activation => 500 ; session non marquée payée ne bloque pas l'activation", async () => {
  const a = setup({ activatePlan: () => Promise.resolve({ expiresAt: null, error: "boom" }) });
  assert.equal((await handleVerify(post(), a.deps)).status, 500);
  assert.equal(a.marked.length, 0);
  const b = setup({ markPaid: () => Promise.resolve({ error: "db" }) });
  assert.equal((await handleVerify(post(), b.deps)).status, 200);
});

Deno.test("SasPay injoignable => 502 ; lecture de session impossible => 500", async () => {
  const a = setup({ stateStatus: 503 });
  const r = await handleVerify(post(), a.deps);
  assert.equal(r.status, 502);
  assert.equal(await err(r), "provider_unavailable");
  const b = setup({ paymentStatus: 500 });
  assert.equal((await handleVerify(post(), b.deps)).status, 502);
  const c = setup({ findSession: () => Promise.reject(new Error("db")) });
  assert.equal((await handleVerify(post(), c.deps)).status, 500);
  assert.equal(a.calls.length + b.calls.length + c.calls.length, 0);
});

Deno.test("clé SasPay absente => 500 sans appel", async () => {
  const { deps, urls } = setup({ env: { ALLOWED_ORIGINS: "https://das.example.com" } });
  assert.equal((await handleVerify(post(), deps)).status, 500);
  assert.equal(urls.length, 0);
});

Deno.test("limitation de débit : 429 + Retry-After, SasPay jamais appelé ; indisponible => 500", async () => {
  const a = setup({ allowAttempt: () => Promise.resolve(false) });
  const res = await handleVerify(post(), a.deps);
  assert.equal(res.status, 429);
  assert.equal(res.headers.get("Retry-After"), "600");
  const b = setup({ allowAttempt: () => Promise.reject(new Error("db down")) });
  assert.equal((await handleVerify(post(), b.deps)).status, 500);
  assert.equal(a.urls.length + b.urls.length + a.lookups.length + b.lookups.length, 0);
});

Deno.test("OPTIONS => 204 ; GET => 405", async () => {
  const { deps } = setup();
  assert.equal((await handleVerify(new Request("https://f/v", { method: "OPTIONS", headers: { Origin: "https://das.example.com" } }), deps)).status, 204);
  assert.equal((await handleVerify(new Request("https://f/v", { method: "GET" }), deps)).status, 405);
});
