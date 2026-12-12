import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import type { ActivatePlanArgs } from "../_shared/billing.ts";
import type { CheckoutSession } from "../_shared/saspay.ts";
import { handleWebhook, SCAN_LIMIT, type WebhookDeps } from "./handler.ts";

const NOW = 1_800_000_000;
const SECRET = "whsec_test";
const USER = "aaaaaaaa-0000-0000-0000-00000000000a";
const OTHER = "bbbbbbbb-0000-0000-0000-00000000000b";
const TX = "11111111-1111-4111-8111-111111111111";
const SID = "22222222-2222-4222-8222-222222222222";
const SID2 = "44444444-4444-4444-8444-444444444444";
const ENV: Record<string, string> = { SASPAY_SECRET_KEY: "sk_test_abc", SASPAY_ALLOW_SANDBOX: "true", SASPAY_WEBHOOK_SECRET: SECRET };

const session = (over: Partial<CheckoutSession> = {}): CheckoutSession => ({
  id: "33333333-3333-4333-8333-333333333333", userId: USER, provider: "saspay-sandbox", providerSessionId: SID,
  plan: "premium", amount: 17900, currency: "XOF", status: "pending", transactionId: null, ...over,
});
const OK_PAYMENT = { status: "SUCCESS", requested_amount: "17900.00", currency: "XOF" };

type Over = Omit<Partial<WebhookDeps>, "env"> & {
  env?: Record<string, string>;
  payment?: unknown;
  paymentStatus?: number;
  states?: Record<string, unknown>;
  stateStatus?: Record<string, number>; // code HTTP renvoyé pour l'état de certaines sessions
};

function setup(over: Over = {}) {
  const calls: ActivatePlanArgs[] = [];
  const urls: string[] = [];
  const marked: [string, string][] = [];
  const envelope = (data: unknown, status = 200) => new Response(JSON.stringify({ success: true, data, code: status }), { status });
  const deps: WebhookDeps = {
    env: (k) => (over.env ?? ENV)[k],
    now: () => NOW,
    fetch: ((url: string | URL | Request) => {
      const u = String(url);
      urls.push(u);
      const m = /\/checkout-sessions\/([^/]+)\/status\//.exec(u);
      if (m) {
        const code = over.stateStatus?.[m[1]];
        if (code) return Promise.resolve(new Response(JSON.stringify({ success: false }), { status: code }));
        return Promise.resolve(envelope(over.states?.[m[1]] ?? { status: "PENDING", transaction_id: null, transaction_status: null }));
      }
      return Promise.resolve(envelope(over.payment ?? OK_PAYMENT, over.paymentStatus ?? 200));
    }) as typeof fetch,
    findByTransaction: over.findByTransaction ?? (() => Promise.resolve(session({ transactionId: TX }))),
    listPending: over.listPending ?? (() => Promise.resolve([])),
    markPaid: over.markPaid ?? ((id, tx) => { marked.push([id, tx]); return Promise.resolve({ error: null }); }),
    activatePlan: over.activatePlan ?? ((a) => { calls.push(a); return Promise.resolve({ expiresAt: "2026-12-05T00:00:00Z", error: null }); }),
  };
  return { deps, calls, urls, marked };
}

const sign = (body: string, ts = NOW, secret = SECRET) => createHmac("sha256", secret).update(`${ts}.${body}`).digest("hex");
const event = (data: Record<string, unknown> = { id: TX, type: "PAIEMENT", status: "SUCCESS" }, name = "transaction.success") =>
  JSON.stringify({ event: name, data });
function hook(body: string, headers: Record<string, string> | null = null, method = "POST") {
  const h = headers ?? { "x-webhook-signature": sign(body), "x-webhook-timestamp": String(NOW) };
  return new Request("https://f/hook", { method, headers: { "Content-Type": "application/json", ...h }, body: method === "GET" ? undefined : body });
}
const body = async (r: Response) => await r.json();

Deno.test("succès : plan activé pour le propriétaire de la session, montant relu chez SasPay", async () => {
  const { deps, calls, marked, urls } = setup();
  const res = await handleWebhook(hook(event()), deps);
  assert.equal(res.status, 200);
  assert.deepEqual(await body(res), { ok: true });
  assert.deepEqual(calls, [{ userId: USER, plan: "premium", provider: "saspay-sandbox", transactionId: TX, amount: 17900, method: "online" }]);
  assert.deepEqual(marked, [["33333333-3333-4333-8333-333333333333", TX]]);
  assert.equal(urls.at(-1), `https://sandbox-api.saspay.me/api/v1/payments/${TX}/verify/`);
});

Deno.test("transaction pas encore liée : retrouvée parmi les sessions récentes non payées", async () => {
  const mine = session({ id: "55555555-5555-4555-8555-555555555555", userId: OTHER, providerSessionId: SID2 });
  const { deps, calls, urls } = setup({
    findByTransaction: () => Promise.resolve(null),
    listPending: () => Promise.resolve([session(), mine]),
    states: { [SID2]: { status: "PAID", transaction_id: TX, transaction_status: "SUCCESS" } },
  });
  const res = await handleWebhook(hook(event()), deps);
  assert.equal(res.status, 200);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].userId, OTHER);
  assert.ok(urls.some((u) => u.includes(`/checkout-sessions/${SID}/status/`)));
  assert.ok(urls.some((u) => u.includes(`/checkout-sessions/${SID2}/status/`)));
});

Deno.test("ATTAQUE: l'utilisateur annoncé dans le corps du webhook est ignoré", async () => {
  const { deps, calls } = setup();
  const payload = event({ id: TX, type: "PAIEMENT", user_id: OTHER, partnerId: OTHER, metadata: { user_id: OTHER, plan: "enterprise" } });
  assert.equal((await handleWebhook(hook(payload), deps)).status, 200);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].userId, USER);
  assert.equal(calls[0].plan, "premium");
});

Deno.test("ATTAQUE: signature absente, fausse, ou calculée avec un autre secret => 401", async () => {
  const b = event();
  const cases: Record<string, string>[] = [
    {},
    { "x-webhook-signature": sign(b), "x-webhook-timestamp": "" },
    { "x-webhook-signature": "0".repeat(64), "x-webhook-timestamp": String(NOW) },
    { "x-webhook-signature": sign(b, NOW, "autre-secret"), "x-webhook-timestamp": String(NOW) },
  ];
  for (const headers of cases) {
    const { deps, calls, urls } = setup();
    assert.equal((await handleWebhook(hook(b, headers), deps)).status, 401);
    assert.equal(calls.length + urls.length, 0);
  }
});

Deno.test("ATTAQUE: corps modifié après signature, ou rejeu tardif => 401", async () => {
  const signed = event({ id: TX, type: "PAIEMENT" });
  const forged = event({ id: "99999999-9999-4999-8999-999999999999", type: "PAIEMENT" });
  const a = setup();
  assert.equal((await handleWebhook(hook(forged, { "x-webhook-signature": sign(signed), "x-webhook-timestamp": String(NOW) }), a.deps)).status, 401);

  const old = NOW - 301;
  const b = setup();
  assert.equal((await handleWebhook(hook(signed, { "x-webhook-signature": sign(signed, old), "x-webhook-timestamp": String(old) }), b.deps)).status, 401);
  assert.equal(a.calls.length + b.calls.length + a.urls.length + b.urls.length, 0);
});

Deno.test("secret de webhook ou clé SasPay absents => 500 (jamais d'acceptation sans secret)", async () => {
  const a = setup({ env: { SASPAY_SECRET_KEY: "sk_test_abc" } });
  assert.equal((await handleWebhook(hook(event()), a.deps)).status, 500);
  const b = setup({ env: { SASPAY_WEBHOOK_SECRET: SECRET } });
  assert.equal((await handleWebhook(hook(event()), b.deps)).status, 500);
  assert.equal(a.calls.length + b.calls.length, 0);
});

Deno.test("GET => 405 ; autres événements et retraits ignorés avec 200", async () => {
  const { deps, calls, urls } = setup();
  assert.equal((await handleWebhook(hook(event(), null, "GET"), deps)).status, 405);
  assert.deepEqual(await body(await handleWebhook(hook(event(undefined, "transaction.failed")), deps)), { ignored: "event" });
  assert.deepEqual(await body(await handleWebhook(hook(event(undefined, "webhook.test")), deps)), { ignored: "event" });
  assert.deepEqual(await body(await handleWebhook(hook(event({ id: TX, type: "RETRAIT" })), deps)), { ignored: "not_a_payin" });
  assert.equal(calls.length + urls.length, 0);
});

Deno.test("corps signé mais invalide => 400", async () => {
  const { deps } = setup();
  const notJson = "pas du json";
  assert.equal((await handleWebhook(hook(notJson), deps)).status, 400);
  assert.equal((await handleWebhook(hook(event({ id: "pas-un-uuid" })), deps)).status, 400);
  assert.equal((await handleWebhook(hook(JSON.stringify({ event: "transaction.success" })), deps)).status, 400);
});

Deno.test("ATTAQUE: événement « succès » mais SasPay dit FAILED => rien activé", async () => {
  const { deps, calls } = setup({ payment: { ...OK_PAYMENT, status: "FAILED" } });
  assert.deepEqual(await body(await handleWebhook(hook(event()), deps)), { ignored: "not_success" });
  assert.equal(calls.length, 0);
});

Deno.test("paiement pas encore confirmé => 503 pour que SasPay réessaie", async () => {
  const { deps, calls } = setup({ payment: { ...OK_PAYMENT, status: "PENDING" } });
  assert.equal((await handleWebhook(hook(event()), deps)).status, 503);
  assert.equal(calls.length, 0);
});

Deno.test("ATTAQUE: montant ou devise inattendus => ignoré, rien activé", async () => {
  for (const payment of [{ ...OK_PAYMENT, requested_amount: "200.00" }, { ...OK_PAYMENT, currency: "EUR" }]) {
    const { deps, calls } = setup({ payment });
    assert.deepEqual(await body(await handleWebhook(hook(event()), deps)), { ignored: "amount_mismatch" });
    assert.equal(calls.length, 0);
  }
});

Deno.test("transaction inconnue de DAS => 200 ignorée, rien activé", async () => {
  const { deps, calls } = setup({ findByTransaction: () => Promise.resolve(null), listPending: () => Promise.resolve([session()]) });
  assert.deepEqual(await body(await handleWebhook(hook(event()), deps)), { ignored: "no_session" });
  assert.equal(calls.length, 0);
});

Deno.test("SasPay injoignable => 502 ; base indisponible => 500 (SasPay réessaiera)", async () => {
  const a = setup({ paymentStatus: 503 });
  assert.equal((await handleWebhook(hook(event()), a.deps)).status, 502);
  const b = setup({ findByTransaction: () => Promise.reject(new Error("db")) });
  assert.equal((await handleWebhook(hook(event()), b.deps)).status, 500);
  assert.equal(a.calls.length + b.calls.length, 0);
});

Deno.test("activation : doublon d'un autre compte => 200 ignoré ; autre erreur => 500 ; rejeu => idempotent", async () => {
  const dup = setup({ activatePlan: () => Promise.resolve({ expiresAt: null, error: "transaction_already_used" }) });
  assert.deepEqual(await body(await handleWebhook(hook(event()), dup.deps)), { ignored: "already_used" });
  const boom = setup({ activatePlan: () => Promise.resolve({ expiresAt: null, error: "boom" }) });
  assert.equal((await handleWebhook(hook(event()), boom.deps)).status, 500);

  const replay = setup();
  assert.equal((await handleWebhook(hook(event()), replay.deps)).status, 200);
  assert.equal((await handleWebhook(hook(event()), replay.deps)).status, 200);
  assert.equal(replay.calls.length, 2); // l'unicité (provider, transaction) en base empêche la double activation
  assert.equal(replay.calls[0].transactionId, replay.calls[1].transactionId);
});

const pendingSession = (n: number) =>
  session({
    id: `55555555-5555-4555-8555-${String(n).padStart(12, "0")}`,
    providerSessionId: `66666666-6666-4666-8666-${String(n).padStart(12, "0")}`,
    userId: n === 0 ? OTHER : USER,
  });

Deno.test("une session expirée chez SasPay (404) ne bloque pas la recherche des suivantes", async () => {
  const dead = pendingSession(1);
  const mine = pendingSession(0);
  const { deps, calls } = setup({
    findByTransaction: () => Promise.resolve(null),
    listPending: () => Promise.resolve([dead, mine]),
    stateStatus: { [dead.providerSessionId]: 404 },
    states: { [mine.providerSessionId]: { status: "PAID", transaction_id: TX, transaction_status: "SUCCESS" } },
  });
  assert.equal((await handleWebhook(hook(event()), deps)).status, 200);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].userId, OTHER);
});

Deno.test("recherche parallèle : la bonne session est trouvée au-delà du premier lot", async () => {
  const list = Array.from({ length: 25 }, (_, i) => pendingSession(i + 1));
  const mine = pendingSession(0);
  list[22] = mine;
  const { deps, calls, urls } = setup({
    findByTransaction: () => Promise.resolve(null),
    listPending: () => Promise.resolve(list),
    states: { [mine.providerSessionId]: { status: "PAID", transaction_id: TX, transaction_status: "SUCCESS" } },
  });
  assert.equal((await handleWebhook(hook(event()), deps)).status, 200);
  assert.equal(calls[0].userId, OTHER);
  assert.ok(urls.filter((u) => u.includes("/checkout-sessions/")).length <= 30);
});

Deno.test("fenêtre de recherche pleine sans correspondance => 503 (SasPay réessaiera), jamais « ignoré »", async () => {
  const list = Array.from({ length: SCAN_LIMIT }, (_, i) => pendingSession(i + 1));
  const { deps, calls } = setup({ findByTransaction: () => Promise.resolve(null), listPending: (_p, limit) => Promise.resolve(list.slice(0, limit)) });
  const res = await handleWebhook(hook(event()), deps);
  assert.equal(res.status, 503);
  assert.equal(calls.length, 0);
});

Deno.test("SasPay injoignable pendant la recherche, sans correspondance => 502 (réessai)", async () => {
  const a = pendingSession(1);
  const { deps, calls } = setup({
    findByTransaction: () => Promise.resolve(null),
    listPending: () => Promise.resolve([a]),
    stateStatus: { [a.providerSessionId]: 503 },
  });
  assert.equal((await handleWebhook(hook(event()), deps)).status, 502);
  assert.equal(calls.length, 0);
});

Deno.test("identifiant de transaction en majuscules : normalisé avant la recherche", async () => {
  const seen: string[] = [];
  const { deps, calls } = setup({
    findByTransaction: (_p, tx) => { seen.push(tx); return Promise.resolve(session({ transactionId: TX })); },
  });
  assert.equal((await handleWebhook(hook(event({ id: TX.toUpperCase(), type: "PAIEMENT" })), deps)).status, 200);
  assert.deepEqual(seen, [TX]);
  assert.equal(calls[0].transactionId, TX);
});
