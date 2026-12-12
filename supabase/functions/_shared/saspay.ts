// Logique SasPay partagée (appels API, signature des webhooks, contrôle d'un paiement).
// Spécification relevée dans la documentation officielle https://docs.saspay.me :
//   - base : https://api.saspay.me/api/v1 (production, clés sk_live_) ou https://sandbox-api.saspay.me/api/v1
//     (test, clés sk_test_) ; authentification « Authorization: Bearer sk_... »
//     (sk_test_... = bac à sable sans argent réel, sk_live_... = production)
//   - création d'une page de paiement : POST /checkout-sessions/ -> data.id, data.checkout_url
//   - état d'une session : GET /checkout-sessions/{id}/status/ -> status, transaction_id, transaction_status
//   - vérification d'un paiement : GET /payments/{payment_id}/verify/ -> status, requested_amount, currency
//   - toutes les réponses sont enveloppées : {"success": true, "data": {...}, "code": 200}
//   - webhooks : en-têtes X-Webhook-Signature / X-Webhook-Timestamp, HMAC-SHA256 de « {timestamp}.{corps brut} »
//   - statuts d'un paiement : PENDING, SUCCESS, FAILED, CANCELLED
//
// Rien de ce qui vient du client ou du corps d'un webhook n'est cru : le statut, le montant et la
// devise sont toujours relus auprès de SasPay avec la clé secrète du serveur.

import { isUuid, type PaidPlan, PLAN_PRICES_XOF, safeEqual } from "./billing.ts";

export const DEFAULT_BASE_URL = "https://api.saspay.me/api/v1";
export const SANDBOX_BASE_URL = "https://sandbox-api.saspay.me/api/v1";

// La vérification SasPay ne dit pas si le client a payé par mobile money ou par carte.
export const PAYMENT_METHOD = "online";

export interface SaspayConfig {
  secretKey: string;
  baseUrl: string;
  sandbox: boolean;
}

// Le mode (test ou production) est déduit de la clé elle-même : impossible de les mélanger par
// une variable oubliée. Une clé qui n'a aucun des deux préfixes est refusée (échec « fermé »).
export function readConfig(env: (key: string) => string | undefined): SaspayConfig | null {
  const secretKey = env("SASPAY_SECRET_KEY")?.trim();
  if (!secretKey) return null;
  let sandbox: boolean;
  if (secretKey.startsWith("sk_test_")) {
    // Un paiement de test active un vrai Premium : une clé de test oubliée en production
    // l'offrirait à tout le monde. Elle n'est donc acceptée que sur demande explicite.
    if (env("SASPAY_ALLOW_SANDBOX")?.trim() !== "true") {
      console.error("saspay: clé de test refusée (SASPAY_ALLOW_SANDBOX=true requis, pour la recette uniquement)");
      return null;
    }
    sandbox = true;
  } else if (secretKey.startsWith("sk_live_")) sandbox = false;
  else return null;

  const baseUrl = (env("SASPAY_API_BASE_URL") ?? (sandbox ? SANDBOX_BASE_URL : DEFAULT_BASE_URL)).trim().replace(/\/+$/, "");
  try {
    if (new URL(baseUrl).protocol !== "https:") return null;
  } catch {
    return null;
  }
  return { secretKey, baseUrl, sandbox };
}

// Les paiements de test et de production ne se mélangent jamais dans la table payments.
export function providerName(cfg: SaspayConfig): string {
  return cfg.sandbox ? "saspay-sandbox" : "saspay";
}

export class SaspayError extends Error {
  constructor(public code: "unreachable" | "bad_response" | "rejected" | "not_found", public status?: number) {
    super(code);
  }
}

async function request(
  cfg: SaspayConfig,
  method: "GET" | "POST",
  path: string,
  fetchImpl: typeof fetch,
  body?: unknown,
): Promise<Record<string, unknown>> {
  let res: Response;
  try {
    res = await fetchImpl(`${cfg.baseUrl}${path}`, {
      method,
      headers: {
        Authorization: `Bearer ${cfg.secretKey}`,
        Accept: "application/json",
        ...(body === undefined ? {} : { "Content-Type": "application/json" }),
      },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(10_000),
    });
  } catch {
    throw new SaspayError("unreachable");
  }

  if (res.status === 404) throw new SaspayError("not_found", 404);
  // Erreur transitoire côté SasPay ou limite de débit : l'appelant peut réessayer plus tard.
  if (res.status >= 500 || res.status === 429) throw new SaspayError("unreachable", res.status);

  let json: Record<string, unknown>;
  try {
    json = await res.json();
  } catch {
    throw new SaspayError("bad_response", res.status);
  }
  if (!res.ok || json.success === false) throw new SaspayError("rejected", res.status);
  const data = json.data;
  if (!data || typeof data !== "object" || Array.isArray(data)) throw new SaspayError("bad_response", res.status);
  return data as Record<string, unknown>;
}

// La page de paiement est hébergée par SasPay : on ne redirige jamais le client vers une autre adresse.
export function isTrustedCheckoutUrl(value: unknown): value is string {
  if (typeof value !== "string") return false;
  try {
    const url = new URL(value);
    return url.protocol === "https:" && (url.hostname === "saspay.me" || url.hostname.endsWith(".saspay.me"));
  } catch {
    return false;
  }
}

export interface CheckoutParams {
  amount: number;
  currency: string;
  description: string;
  customerEmail: string;
  customerName: string;
  returnUrl: string;
  metadata: Record<string, string>;
}

export async function createCheckoutSession(
  cfg: SaspayConfig,
  p: CheckoutParams,
  fetchImpl: typeof fetch = fetch,
): Promise<{ id: string; checkoutUrl: string }> {
  const data = await request(cfg, "POST", "/checkout-sessions/", fetchImpl, {
    amount: p.amount.toFixed(2),
    currency: p.currency,
    description: p.description,
    customer_email: p.customerEmail,
    customer_name: p.customerName,
    return_url: p.returnUrl,
    metadata: p.metadata,
  });
  if (!isUuid(data.id) || !isTrustedCheckoutUrl(data.checkout_url)) throw new SaspayError("bad_response");
  return { id: data.id, checkoutUrl: data.checkout_url };
}

export interface SessionState {
  status: string | null;
  transactionId: string | null;
  transactionStatus: string | null;
}

const str = (v: unknown) => (typeof v === "string" && v ? v : null);

export async function getSessionState(
  cfg: SaspayConfig,
  sessionId: string,
  fetchImpl: typeof fetch = fetch,
): Promise<SessionState> {
  if (!isUuid(sessionId)) throw new SaspayError("bad_response");
  const data = await request(cfg, "GET", `/checkout-sessions/${sessionId}/status/`, fetchImpl);
  return {
    status: str(data.status),
    transactionId: isUuid(data.transaction_id) ? data.transaction_id : null,
    transactionStatus: str(data.transaction_status),
  };
}

export interface PaymentCheck {
  status: string | null;
  requestedAmount: number | null;
  currency: string | null;
}

export async function verifyPayment(
  cfg: SaspayConfig,
  paymentId: string,
  fetchImpl: typeof fetch = fetch,
): Promise<PaymentCheck> {
  if (!isUuid(paymentId)) throw new SaspayError("bad_response");
  const data = await request(cfg, "GET", `/payments/${paymentId}/verify/`, fetchImpl);
  const raw = typeof data.requested_amount === "string" ? Number(data.requested_amount) : data.requested_amount;
  return {
    status: str(data.status),
    requestedAmount: typeof raw === "number" && Number.isFinite(raw) ? raw : null,
    currency: str(data.currency),
  };
}

// Ce que le serveur a enregistré au moment de créer la page de paiement.
export interface CheckoutSession {
  id: string;
  userId: string;
  provider: string;
  providerSessionId: string;
  plan: PaidPlan;
  amount: number;
  currency: string;
  status: "pending" | "paid";
  transactionId: string | null;
}

// Ligne brute de la table checkout_sessions, telle que renvoyée par supabase-js.
export interface CheckoutSessionRow {
  id: string;
  user_id: string;
  provider: string;
  provider_session_id: string;
  plan: PaidPlan;
  amount: number;
  currency: string;
  status: "pending" | "paid";
  transaction_id: string | null;
}

export function sessionFromRow(r: CheckoutSessionRow): CheckoutSession {
  return {
    id: r.id,
    userId: r.user_id,
    provider: r.provider,
    providerSessionId: r.provider_session_id,
    plan: r.plan,
    amount: r.amount,
    currency: r.currency,
    status: r.status,
    transactionId: r.transaction_id,
  };
}

export type Confirmation =
  | { ok: true; plan: PaidPlan; amount: number }
  | { ok: false; reason: "pending" | "failed" | "amount_mismatch" };

// Un paiement n'est accepté que s'il est SUCCESS chez SasPay ET que le montant et la devise
// correspondent exactement à ce que le serveur avait demandé pour cette session. Le plan est celui
// de la session (fixé par le serveur) : un changement de tarif après la création de la page ne
// fait donc pas perdre un paiement fait au prix affiché au client.
export async function confirmPayment(
  cfg: SaspayConfig,
  transactionId: string,
  expected: Pick<CheckoutSession, "plan" | "amount" | "currency">,
  fetchImpl: typeof fetch = fetch,
): Promise<Confirmation> {
  const p = await verifyPayment(cfg, transactionId, fetchImpl);
  if (p.status === null || p.status === "PENDING") return { ok: false, reason: "pending" };
  if (p.status !== "SUCCESS") return { ok: false, reason: "failed" };

  if (
    !Object.hasOwn(PLAN_PRICES_XOF, expected.plan) || p.requestedAmount === null ||
    p.requestedAmount !== expected.amount || p.currency !== expected.currency
  ) {
    return { ok: false, reason: "amount_mismatch" };
  }
  return { ok: true, plan: expected.plan, amount: p.requestedAmount };
}

// Une session dont la transaction a échoué ou a été annulée ne peut plus aboutir.
export function sessionIsDead(state: SessionState): boolean {
  const dead = ["FAILED", "CANCELLED", "EXPIRED"];
  return (state.transactionStatus !== null && dead.includes(state.transactionStatus)) ||
    (state.status !== null && dead.includes(state.status));
}

export const WEBHOOK_TOLERANCE_SECONDS = 300;

// Deux contrôles : l'âge de la notification (anti-rejeu) puis la signature HMAC-SHA256 calculée
// sur le CORPS BRUT reçu (jamais sur une re-sérialisation).
export async function verifyWebhookSignature(
  rawBody: string,
  signature: string | null,
  timestamp: string | null,
  secret: string,
  nowSeconds: number = Math.floor(Date.now() / 1000),
): Promise<boolean> {
  if (!signature || !timestamp || !secret) return false;
  const ts = Number(timestamp);
  if (!Number.isFinite(ts) || Math.abs(nowSeconds - ts) > WEBHOOK_TOLERANCE_SECONDS) return false;

  const enc = new TextEncoder();
  const key = await crypto.subtle.importKey("raw", enc.encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const mac = await crypto.subtle.sign("HMAC", key, enc.encode(`${timestamp}.${rawBody}`));
  const expected = [...new Uint8Array(mac)].map((b) => b.toString(16).padStart(2, "0")).join("");
  return safeEqual(expected, signature.trim().toLowerCase());
}
