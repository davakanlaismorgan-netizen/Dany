import { buildCors, jsonResponse } from "../_shared/http.ts";
import { type ActivatePlan, isUuid } from "../_shared/billing.ts";
import {
  type CheckoutSession,
  confirmPayment,
  getSessionState,
  PAYMENT_METHOD,
  providerName,
  readConfig,
  SaspayError,
  sessionIsDead,
} from "../_shared/saspay.ts";

export interface VerifyDeps {
  env: (key: string) => string | undefined;
  fetch: typeof fetch;
  // Renvoie l'identifiant de l'utilisateur authentifié par le jeton, ou null.
  getUserId: (authHeader: string) => Promise<string | null>;
  // Limitation de débit par utilisateur : false si la limite est atteinte. Peut lever (échec = refus).
  allowAttempt: (userId: string) => Promise<boolean>;
  // Cherche une session DE CET UTILISATEUR : celle de `ref`, ou à défaut sa dernière session non payée.
  findSession: (userId: string, ref: string | null) => Promise<CheckoutSession | null>;
  markPaid: (sessionId: string, transactionId: string) => Promise<{ error: string | null }>;
  activatePlan: ActivatePlan;
}

// Appelée par le navigateur au retour de la page de paiement SasPay. Le client n'envoie au plus que
// la référence de SA session : le statut, le montant et donc le plan viennent de SasPay et de ce que
// le serveur avait enregistré, jamais du client.
export async function handleVerify(req: Request, deps: VerifyDeps): Promise<Response> {
  const cors = buildCors(req, deps.env("ALLOWED_ORIGINS"));
  if (req.method === "OPTIONS") return new Response(null, { status: 204, headers: cors });
  if (req.method !== "POST") return jsonResponse(cors, { verified: false, error: "method_not_allowed" }, 405);

  const authHeader = req.headers.get("Authorization");
  const userId = authHeader ? await deps.getUserId(authHeader) : null;
  if (!userId) return jsonResponse(cors, { verified: false, error: "unauthorized" }, 401);

  let body: unknown;
  try {
    body = await req.json();
  } catch {
    return jsonResponse(cors, { verified: false, error: "invalid_request" }, 400);
  }
  const rawRef = (body as { session?: unknown } | null)?.session;
  if (rawRef !== undefined && rawRef !== null && !isUuid(rawRef)) {
    return jsonResponse(cors, { verified: false, error: "invalid_request" }, 400);
  }
  const ref = isUuid(rawRef) ? rawRef : null;

  // Avant tout appel à SasPay : un compte ne peut pas faire consommer l'API en boucle.
  let allowed: boolean;
  try {
    allowed = await deps.allowAttempt(userId);
  } catch (e) {
    console.error("verify-saspay: limitation de débit indisponible:", e);
    return jsonResponse(cors, { verified: false, error: "server_error" }, 500); // on échoue fermé
  }
  if (!allowed) {
    return new Response(JSON.stringify({ verified: false, error: "rate_limited" }), {
      status: 429,
      headers: { ...cors, "Content-Type": "application/json", "Retry-After": "600" },
    });
  }

  const cfg = readConfig(deps.env);
  if (!cfg) {
    console.error("verify-saspay: SASPAY_SECRET_KEY absente ou invalide dans les secrets de la fonction");
    return jsonResponse(cors, { verified: false, error: "server_error" }, 500);
  }

  let session: CheckoutSession | null;
  try {
    session = await deps.findSession(userId, ref);
  } catch (e) {
    console.error("verify-saspay: lecture de la session impossible:", e);
    return jsonResponse(cors, { verified: false, error: "server_error" }, 500);
  }
  if (!session) return jsonResponse(cors, { verified: false, error: "unknown_session" }, 404);
  // Une session créée avec une clé de test ne peut pas être validée avec une clé de production (et inversement).
  if (session.provider !== providerName(cfg)) {
    console.error(`verify-saspay: session ${session.id} créée en ${session.provider}, vérifiée en ${providerName(cfg)}`);
    return jsonResponse(cors, { verified: false, error: "provider_mismatch" }, 409);
  }

  try {
    const state = await getSessionState(cfg, session.providerSessionId, deps.fetch);
    if (!state.transactionId) {
      // Aucun paiement lancé sur cette page (client revenu sans payer), ou pas encore enregistré.
      return sessionIsDead(state)
        ? jsonResponse(cors, { verified: false, error: "payment_not_successful" }, 400)
        : jsonResponse(cors, { verified: false, error: "payment_pending" }, 202);
    }

    const check = await confirmPayment(cfg, state.transactionId, session, deps.fetch);
    if (!check.ok) {
      if (check.reason === "pending") return jsonResponse(cors, { verified: false, error: "payment_pending" }, 202);
      if (check.reason === "failed") return jsonResponse(cors, { verified: false, error: "payment_not_successful" }, 400);
      console.error(`verify-saspay: montant ou devise inattendus pour la session ${session.id}`);
      return jsonResponse(cors, { verified: false, error: "amount_mismatch" }, 400);
    }

    const result = await deps.activatePlan({
      userId,
      plan: check.plan,
      provider: session.provider,
      transactionId: state.transactionId,
      amount: check.amount,
      method: PAYMENT_METHOD,
    });
    if (result.error) {
      if (result.error.includes("transaction_already_used")) {
        return jsonResponse(cors, { verified: false, error: "already_used" }, 409);
      }
      console.error("verify-saspay: activation impossible:", result.error);
      return jsonResponse(cors, { verified: false, error: "server_error" }, 500);
    }

    const marked = await deps.markPaid(session.id, state.transactionId);
    if (marked.error) console.error("verify-saspay: session non marquée payée (le plan est bien activé):", marked.error);
    return jsonResponse(cors, { verified: true, plan: check.plan, expires_at: result.expiresAt });
  } catch (err) {
    if (err instanceof SaspayError) {
      console.error(`verify-saspay: SasPay injoignable ou réponse invalide (${err.code}, ${err.status ?? "-"})`);
      return jsonResponse(cors, { verified: false, error: "provider_unavailable" }, 502);
    }
    throw err;
  }
}
