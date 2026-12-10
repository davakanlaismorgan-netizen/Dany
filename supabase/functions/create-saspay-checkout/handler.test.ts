import assert from "node:assert/strict";
import { type CreateDeps, handleCreate, type NewSession } from "./handler.ts";

const USER = "aaaaaaaa-0000-0000-0000-00000000000a";
const SID = "22222222-2222-4222-8222-222222222222";
const REF = "33333333-3333-4333-8333-333333333333";
const ENV: Record<string, string> = {
  SASPAY_SECRET_KEY: "sk_test_abc",
  SASPAY_ALLOW_SANDBOX: "true",
  SITE_URL: "https://das.example.com",
  ALLOWED_ORIGINS: "https://das.example.com",
};

function setup(over: Omit<Partial<CreateDeps>, "env"> & { env?: Record<string, string>; res?: () => Response } = {}) {
  const saved: NewSession[] = [];
  const calls: { url: string; init: RequestInit }[] = [];
  const deps: CreateDeps = {
    env: (k) => (over.env ?? ENV)[k],
    fetch: ((url: string | URL | Request, init?: RequestInit) => {
      calls.push({ url: String(url), init: init ?? {} });
      return Promise.resolve(
        over.res?.() ?? new Response(JSON.stringify({ success: true, data: { id: SID, checkout_url: "https://pay.saspay.me/checkout/abc" }, code: 201 }), { status: 201 }),
      );
    }) as typeof fetch,
    newId: () => REF,
    getUser: over.getUser ?? (() => Promise.resolve({ id: USER, email: "awa@example.com", fullName: "Awa Sossou" })),
    allowAttempt: over.allowAttempt ?? (() => Promise.resolve(true)),
    saveSession: over.saveSession ?? ((s) => { saved.push(s); return Promise.resolve({ error: null }); }),
  };
  return { deps, saved, calls };
}
const post = (body: unknown = {}, headers: Record<string, string> = { Authorization: "Bearer t" }) =>
  new Request("https://f/create", { method: "POST", headers: { "Content-Type": "application/json", ...headers }, body: JSON.stringify(body) });
const err = async (r: Response) => (await r.json()).error;

Deno.test("succès : page de paiement créée, session enregistrée avec le prix du serveur", async () => {
  const { deps, saved, calls } = setup();
  const res = await handleCreate(post(), deps);
  assert.equal(res.status, 200);
  assert.deepEqual(await res.json(), { checkout_url: "https://pay.saspay.me/checkout/abc", session: REF });
  assert.deepEqual(saved, [{
    id: REF, userId: USER, provider: "saspay-sandbox", providerSessionId: SID, plan: "premium", amount: 17900, currency: "XOF",
  }]);
  const sent = JSON.parse(String(calls[0].init.body));
  assert.equal(sent.amount, "17900.00");
  assert.equal(sent.currency, "XOF");
  assert.equal(sent.customer_email, "awa@example.com");
  assert.equal(sent.customer_name, "Awa Sossou");
  assert.equal(sent.return_url, `https://das.example.com/pricing?checkout=${REF}`);
  assert.deepEqual(sent.metadata, { user_id: USER, plan: "premium", ref: REF });
});

Deno.test("ATTAQUE: le client ne choisit ni le montant, ni le plan, ni l'adresse de retour", async () => {
  const { deps, saved, calls } = setup();
  const res = await handleCreate(post({ amount: 1, plan: "enterprise", currency: "EUR", return_url: "https://evil.example" }), deps);
  assert.equal(res.status, 200);
  const sent = JSON.parse(String(calls[0].init.body));
  assert.equal(sent.amount, "17900.00");
  assert.equal(sent.currency, "XOF");
  assert.ok(String(sent.return_url).startsWith("https://das.example.com/"));
  assert.equal(saved[0].plan, "premium");
  assert.equal(saved[0].amount, 17900);
});

Deno.test("adresse de retour : SITE_URL prioritaire, sinon origine autorisée, jamais une origine inconnue", async () => {
  const noSite = { SASPAY_SECRET_KEY: "sk_test_abc", SASPAY_ALLOW_SANDBOX: "true", ALLOWED_ORIGINS: "https://das.example.com" };
  const a = setup({ env: noSite });
  assert.equal((await handleCreate(post({}, { Authorization: "Bearer t", Origin: "https://das.example.com" }), a.deps)).status, 200);
  assert.equal(JSON.parse(String(a.calls[0].init.body)).return_url, `https://das.example.com/pricing?checkout=${REF}`);

  const b = setup({ env: noSite });
  const res = await handleCreate(post({}, { Authorization: "Bearer t", Origin: "https://evil.example" }), b.deps);
  assert.equal(res.status, 500);
  assert.equal(b.calls.length, 0);

  const c = setup({ env: { ...noSite, SITE_URL: "http://das.example.com" } }); // http refusé hors localhost
  assert.equal((await handleCreate(post(), c.deps)).status, 500);
});

Deno.test("sans jeton valide : 401, SasPay jamais appelé", async () => {
  const a = setup();
  assert.equal((await handleCreate(post({}, {}), a.deps)).status, 401);
  const b = setup({ getUser: () => Promise.resolve(null) });
  assert.equal((await handleCreate(post(), b.deps)).status, 401);
  assert.equal(a.calls.length + b.calls.length, 0);
});

Deno.test("compte sans adresse email : 400", async () => {
  const { deps, calls } = setup({ getUser: () => Promise.resolve({ id: USER, email: null, fullName: null }) });
  const res = await handleCreate(post(), deps);
  assert.equal(res.status, 400);
  assert.equal(await err(res), "email_required");
  assert.equal(calls.length, 0);
});

Deno.test("nom absent : repli sur la partie locale de l'email", async () => {
  const { deps, calls } = setup({ getUser: () => Promise.resolve({ id: USER, email: "awa@example.com", fullName: "  " }) });
  await handleCreate(post(), deps);
  assert.equal(JSON.parse(String(calls[0].init.body)).customer_name, "awa");
});

Deno.test("limitation de débit : 429 + Retry-After ; si indisponible, refus (échec fermé)", async () => {
  const a = setup({ allowAttempt: () => Promise.resolve(false) });
  const res = await handleCreate(post(), a.deps);
  assert.equal(res.status, 429);
  assert.equal(res.headers.get("Retry-After"), "600");
  const b = setup({ allowAttempt: () => Promise.reject(new Error("db down")) });
  assert.equal((await handleCreate(post(), b.deps)).status, 500);
  assert.equal(a.calls.length + b.calls.length, 0);
});

Deno.test("clé SasPay absente ou invalide => 500 sans appel", async () => {
  for (const key of [undefined, "", "pk_live_x"]) {
    const { deps, calls } = setup({ env: { ...ENV, ...(key === undefined ? {} : { SASPAY_SECRET_KEY: key }), ...(key === undefined ? { SASPAY_SECRET_KEY: "" } : {}) } });
    assert.equal((await handleCreate(post(), deps)).status, 500);
    assert.equal(calls.length, 0);
  }
});

Deno.test("clé de production : provider « saspay » (sans suffixe sandbox)", async () => {
  const { deps, saved } = setup({ env: { ...ENV, SASPAY_SECRET_KEY: "sk_live_abc" } });
  await handleCreate(post(), deps);
  assert.equal(saved[0].provider, "saspay");
});

Deno.test("SasPay injoignable ou refus => 502, rien d'enregistré", async () => {
  for (const res of [() => new Response("x", { status: 503 }), () => new Response(JSON.stringify({ success: false }), { status: 400 })]) {
    const { deps, saved } = setup({ res });
    const r = await handleCreate(post(), deps);
    assert.equal(r.status, 502);
    assert.equal(await err(r), "provider_unavailable");
    assert.equal(saved.length, 0);
  }
});

Deno.test("adresse de paiement hors saspay.me => 502 : le client n'est jamais redirigé ailleurs", async () => {
  const { deps, saved } = setup({
    res: () => new Response(JSON.stringify({ success: true, data: { id: SID, checkout_url: "https://evil.example/pay" } }), { status: 201 }),
  });
  const r = await handleCreate(post(), deps);
  assert.equal(r.status, 502);
  assert.equal(saved.length, 0);
});

Deno.test("enregistrement impossible => 500 sans révéler l'adresse de paiement", async () => {
  const { deps } = setup({ saveSession: () => Promise.resolve({ error: "db down" }) });
  const r = await handleCreate(post(), deps);
  assert.equal(r.status, 500);
  assert.equal(JSON.stringify(await r.json()).includes("saspay.me"), false);
});

Deno.test("OPTIONS => 204 ; GET => 405 ; CORS limité aux origines autorisées", async () => {
  const { deps } = setup();
  const pre = await handleCreate(new Request("https://f/c", { method: "OPTIONS", headers: { Origin: "https://das.example.com" } }), deps);
  assert.equal(pre.status, 204);
  assert.equal(pre.headers.get("Access-Control-Allow-Origin"), "https://das.example.com");
  const evil = await handleCreate(new Request("https://f/c", { method: "OPTIONS", headers: { Origin: "https://evil.example" } }), deps);
  assert.equal(evil.headers.get("Access-Control-Allow-Origin"), null);
  assert.equal((await handleCreate(new Request("https://f/c", { method: "GET" }), deps)).status, 405);
});
