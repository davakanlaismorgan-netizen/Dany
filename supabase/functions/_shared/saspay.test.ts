import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import {
  confirmPayment,
  createCheckoutSession,
  getSessionState,
  isTrustedCheckoutUrl,
  providerName,
  readConfig,
  SaspayError,
  sessionIsDead,
  verifyPayment,
  verifyWebhookSignature,
} from "./saspay.ts";

const env = (o: Record<string, string>) => (k: string) => o[k];
const TEST_KEY = { SASPAY_SECRET_KEY: "sk_test_abc", SASPAY_ALLOW_SANDBOX: "true" };
const LIVE_KEY = { SASPAY_SECRET_KEY: "sk_live_abc" };
const SID = "22222222-2222-4222-8222-222222222222";
const TX = "11111111-1111-4111-8111-111111111111";
const cfg = readConfig(env(TEST_KEY))!;

const envelope = (data: unknown, status = 200) =>
  new Response(JSON.stringify({ success: true, data, code: status }), { status });

function recorder(res: () => Response) {
  const seen: { url: string; init: RequestInit }[] = [];
  const fetchImpl = ((url: string | URL | Request, init?: RequestInit) => {
    seen.push({ url: String(url), init: init ?? {} });
    return Promise.resolve(res());
  }) as typeof fetch;
  return { seen, fetchImpl };
}
const code = (c: string) => (e: unknown) => e instanceof SaspayError && e.code === c;

Deno.test("readConfig : échec fermé, mode déduit du préfixe de la clé", () => {
  assert.equal(readConfig(env({})), null);
  assert.equal(readConfig(env({ SASPAY_SECRET_KEY: "" })), null);
  assert.equal(readConfig(env({ SASPAY_SECRET_KEY: "pk_live_abc" })), null);
  assert.equal(readConfig(env({ SASPAY_SECRET_KEY: "abc" })), null);
  assert.equal(readConfig(env(TEST_KEY))!.sandbox, true);
  assert.equal(readConfig(env({ SASPAY_SECRET_KEY: "sk_live_abc" }))!.sandbox, false);
  assert.equal(providerName(readConfig(env(TEST_KEY))!), "saspay-sandbox");
  assert.equal(providerName(readConfig(env({ SASPAY_SECRET_KEY: "sk_live_abc" }))!), "saspay");
});

Deno.test("readConfig : une clé de test est refusée sans SASPAY_ALLOW_SANDBOX=true (clé oubliée en production)", () => {
  assert.equal(readConfig(env({ SASPAY_SECRET_KEY: "sk_test_abc" })), null);
  assert.equal(readConfig(env({ SASPAY_SECRET_KEY: "sk_test_abc", SASPAY_ALLOW_SANDBOX: "false" })), null);
  assert.equal(readConfig(env({ SASPAY_SECRET_KEY: "sk_test_abc", SASPAY_ALLOW_SANDBOX: "1" })), null);
  assert.equal(readConfig(env({ SASPAY_SECRET_KEY: "sk_test_abc", SASPAY_ALLOW_SANDBOX: "true" }))!.sandbox, true);
  // La clé de production n'a pas besoin de l'indicateur.
  assert.equal(readConfig(env({ SASPAY_SECRET_KEY: "sk_live_abc" }))!.sandbox, false);
});

Deno.test("readConfig : adresse de l'API en https uniquement, sans barre finale", () => {
  assert.equal(readConfig(env(TEST_KEY))!.baseUrl, "https://sandbox-api.saspay.me/api/v1");
  assert.equal(readConfig(env(LIVE_KEY))!.baseUrl, "https://api.saspay.me/api/v1");
  assert.equal(readConfig(env({ ...TEST_KEY, SASPAY_API_BASE_URL: "https://x.example/api/v1/" }))!.baseUrl, "https://x.example/api/v1");
  assert.equal(readConfig(env({ ...TEST_KEY, SASPAY_API_BASE_URL: "http://x.example" })), null);
  assert.equal(readConfig(env({ ...TEST_KEY, SASPAY_API_BASE_URL: "pas une url" })), null);
});

Deno.test("isTrustedCheckoutUrl : uniquement https sur saspay.me et ses sous-domaines", () => {
  assert.equal(isTrustedCheckoutUrl("https://pay.saspay.me/checkout/abc=="), true);
  assert.equal(isTrustedCheckoutUrl("https://saspay.me/x"), true);
  for (const bad of [
    "http://pay.saspay.me/x", "https://evil.example/x", "https://saspay.me.evil.example/x",
    "https://evilsaspay.me/x", "javascript:alert(1)", "", null, 42,
  ]) assert.equal(isTrustedCheckoutUrl(bad), false, String(bad));
});

Deno.test("createCheckoutSession : requête conforme à la doc, montant en texte décimal", async () => {
  const { seen, fetchImpl } = recorder(() => envelope({ id: SID, checkout_url: "https://pay.saspay.me/checkout/abc" }, 201));
  const out = await createCheckoutSession(cfg, {
    amount: 17900, currency: "XOF", description: "d", customerEmail: "a@b.co", customerName: "A B",
    returnUrl: "https://das.example.com/pricing?checkout=x", metadata: { user_id: "u" },
  }, fetchImpl);
  assert.deepEqual(out, { id: SID, checkoutUrl: "https://pay.saspay.me/checkout/abc" });
  assert.equal(seen[0].url, "https://sandbox-api.saspay.me/api/v1/checkout-sessions/");
  assert.equal(seen[0].init.method, "POST");
  assert.equal((seen[0].init.headers as Record<string, string>).Authorization, "Bearer sk_test_abc");
  const body = JSON.parse(String(seen[0].init.body));
  assert.equal(body.amount, "17900.00");
  assert.equal(body.currency, "XOF");
  assert.equal(body.customer_email, "a@b.co");
  assert.equal(body.return_url, "https://das.example.com/pricing?checkout=x");
});

Deno.test("createCheckoutSession : refuse une adresse de paiement qui n'est pas SasPay", async () => {
  const { fetchImpl } = recorder(() => envelope({ id: SID, checkout_url: "https://evil.example/pay" }, 201));
  await assert.rejects(
    createCheckoutSession(cfg, {
      amount: 1, currency: "XOF", description: "", customerEmail: "a@b.co", customerName: "A", returnUrl: "https://x", metadata: {},
    }, fetchImpl),
    code("bad_response"),
  );
});

Deno.test("appels SasPay : erreurs classées (injoignable, refus, introuvable, réponse invalide)", async () => {
  const cases: [() => Response, string][] = [
    [() => new Response("oops", { status: 500 }), "unreachable"],
    [() => new Response("{}", { status: 429 }), "unreachable"],
    [() => new Response(JSON.stringify({ message: "x" }), { status: 404 }), "not_found"],
    [() => new Response(JSON.stringify({ success: false, error: { code: "x" } }), { status: 400 }), "rejected"],
    [() => new Response("<html>", { status: 200 }), "bad_response"],
    [() => new Response(JSON.stringify({ success: true }), { status: 200 }), "bad_response"],
  ];
  for (const [res, expected] of cases) {
    await assert.rejects(getSessionState(cfg, SID, recorder(res).fetchImpl), code(expected), expected);
  }
  const throwing = (() => Promise.reject(new Error("network"))) as typeof fetch;
  await assert.rejects(getSessionState(cfg, SID, throwing), code("unreachable"));
});

Deno.test("getSessionState : identifiant validé avant d'être placé dans l'URL", async () => {
  const { seen, fetchImpl } = recorder(() => envelope({ status: "PAID", transaction_id: TX, transaction_status: "SUCCESS" }));
  assert.deepEqual(await getSessionState(cfg, SID, fetchImpl), { status: "PAID", transactionId: TX, transactionStatus: "SUCCESS" });
  assert.equal(seen[0].url, `https://sandbox-api.saspay.me/api/v1/checkout-sessions/${SID}/status/`);
  await assert.rejects(getSessionState(cfg, "../../payouts", fetchImpl), code("bad_response"));
  assert.equal(seen.length, 1);
});

Deno.test("getSessionState : session sans paiement lancé", async () => {
  const { fetchImpl } = recorder(() => envelope({ status: "PENDING", transaction_id: null, transaction_status: null }));
  assert.deepEqual(await getSessionState(cfg, SID, fetchImpl), { status: "PENDING", transactionId: null, transactionStatus: null });
});

Deno.test("verifyPayment : montant décimal en texte converti, identifiant validé", async () => {
  const { seen, fetchImpl } = recorder(() => envelope({ status: "SUCCESS", requested_amount: "17900.00", currency: "XOF" }));
  assert.deepEqual(await verifyPayment(cfg, TX, fetchImpl), { status: "SUCCESS", requestedAmount: 17900, currency: "XOF" });
  assert.equal(seen[0].url, `https://sandbox-api.saspay.me/api/v1/payments/${TX}/verify/`);
  await assert.rejects(verifyPayment(cfg, "x/../y", fetchImpl), code("bad_response"));
});

Deno.test("confirmPayment : accepte seulement SUCCESS avec le montant et la devise attendus", async () => {
  const expected = { plan: "premium" as const, amount: 17900, currency: "XOF" };
  const check = (data: unknown) => confirmPayment(cfg, TX, expected, recorder(() => envelope(data)).fetchImpl);

  assert.deepEqual(await check({ status: "SUCCESS", requested_amount: "17900.00", currency: "XOF" }), { ok: true, plan: "premium", amount: 17900 });
  assert.deepEqual(await check({ status: "PENDING", requested_amount: "17900.00", currency: "XOF" }), { ok: false, reason: "pending" });
  assert.deepEqual(await check({ requested_amount: "17900.00", currency: "XOF" }), { ok: false, reason: "pending" });
  assert.deepEqual(await check({ status: "FAILED", requested_amount: "17900.00", currency: "XOF" }), { ok: false, reason: "failed" });
  assert.deepEqual(await check({ status: "CANCELLED", requested_amount: "17900.00", currency: "XOF" }), { ok: false, reason: "failed" });
  // Montant inférieur (ex. 100 FCFA payés pour un Premium) : refusé même si SUCCESS.
  assert.deepEqual(await check({ status: "SUCCESS", requested_amount: "100.00", currency: "XOF" }), { ok: false, reason: "amount_mismatch" });
  assert.deepEqual(await check({ status: "SUCCESS", requested_amount: "17900.50", currency: "XOF" }), { ok: false, reason: "amount_mismatch" });
  assert.deepEqual(await check({ status: "SUCCESS", requested_amount: "17900.00", currency: "XAF" }), { ok: false, reason: "amount_mismatch" });
  assert.deepEqual(await check({ status: "SUCCESS", requested_amount: "17900.00" }), { ok: false, reason: "amount_mismatch" });
  assert.deepEqual(await check({ status: "SUCCESS", currency: "XOF" }), { ok: false, reason: "amount_mismatch" });
});

Deno.test("confirmPayment : le plan et le prix sont ceux de la session (changement de tarif sans perte de paiement)", async () => {
  const oldPrice = { plan: "premium" as const, amount: 15000, currency: "XOF" };
  const pay = (amount: string) => confirmPayment(cfg, TX, oldPrice, recorder(() => envelope({ status: "SUCCESS", requested_amount: amount, currency: "XOF" })).fetchImpl);
  assert.deepEqual(await pay("15000.00"), { ok: true, plan: "premium", amount: 15000 });
  assert.deepEqual(await pay("17900.00"), { ok: false, reason: "amount_mismatch" });
  // Un plan inconnu du serveur n'est jamais accepté, même si le montant correspond.
  const unknown = { plan: "enterprise" as unknown as "premium", amount: 15000, currency: "XOF" };
  const r = await confirmPayment(cfg, TX, unknown, recorder(() => envelope({ status: "SUCCESS", requested_amount: "15000.00", currency: "XOF" })).fetchImpl);
  assert.deepEqual(r, { ok: false, reason: "amount_mismatch" });
});

Deno.test("sessionIsDead : transaction échouée, annulée ou session expirée", () => {
  assert.equal(sessionIsDead({ status: "PENDING", transactionId: null, transactionStatus: null }), false);
  assert.equal(sessionIsDead({ status: "PENDING", transactionId: TX, transactionStatus: "PENDING" }), false);
  assert.equal(sessionIsDead({ status: "PENDING", transactionId: TX, transactionStatus: "FAILED" }), true);
  assert.equal(sessionIsDead({ status: "EXPIRED", transactionId: null, transactionStatus: null }), true);
  assert.equal(sessionIsDead({ status: "CANCELLED", transactionId: null, transactionStatus: null }), true);
});

const sign = (body: string, ts: number, secret: string) => createHmac("sha256", secret).update(`${ts}.${body}`).digest("hex");

Deno.test("verifyWebhookSignature : signature valide, corps altéré, mauvais secret, horodatage hors tolérance", async () => {
  const body = '{"event":"transaction.success","data":{"id":"x"}}';
  const now = 1_800_000_000;
  const good = sign(body, now, "whsec");
  assert.equal(await verifyWebhookSignature(body, good, String(now), "whsec", now), true);
  assert.equal(await verifyWebhookSignature(body, good, String(now), "whsec", now + 299), true);
  assert.equal(await verifyWebhookSignature(body + " ", good, String(now), "whsec", now), false); // corps altéré
  assert.equal(await verifyWebhookSignature(body, good, String(now), "autre", now), false); // mauvais secret
  assert.equal(await verifyWebhookSignature(body, good, String(now), "whsec", now + 301), false); // rejeu tardif
  assert.equal(await verifyWebhookSignature(body, good, String(now), "whsec", now - 301), false); // horodatage futur
  // Horodatage rajeuni par un attaquant : la signature ne correspond plus.
  assert.equal(await verifyWebhookSignature(body, good, String(now + 1000), "whsec", now + 1000), false);
  assert.equal(await verifyWebhookSignature(body, null, String(now), "whsec", now), false);
  assert.equal(await verifyWebhookSignature(body, good, null, "whsec", now), false);
  assert.equal(await verifyWebhookSignature(body, good, "pas-un-nombre", "whsec", now), false);
  assert.equal(await verifyWebhookSignature(body, good, String(now), "", now), false);
});
