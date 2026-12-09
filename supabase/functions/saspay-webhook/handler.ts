import { type ActivatePlan, isUuid } from "../_shared/billing.ts";
import {
  type CheckoutSession,
  confirmPayment,
  getSessionState,
  PAYMENT_METHOD,
  providerName,
  readConfig,
  SaspayError,
  verifyWebhookSignature,
} from "../_shared/saspay.ts";

export interface WebhookDeps {
  env: (key: string) => string | undefined;
  fetch: typeof fetch;
  now?: () => number; // secondes Unix (injectable pour les tests)
  findByTransaction: (provider: string, transactionId: string) => Promise<CheckoutSession | null>;
  // Sessions non payées et récentes (les plus récentes d'abord), au plus `limit`.
  listPending: (provider: string, limit: number) => Promise<CheckoutSession[]>;
  markPaid: (sessionId: string, transactionId: string) => Promise<{ error: string | null }>;
  activatePlan: ActivatePlan;
}

// Nombre de sessions récentes examinées pour retrouver le propriétaire d'une transaction.
export const SCAN_LIMIT = 30;
const SCAN_BATCH = 10; // appels SasPay en parallèle

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });

// Notification serveur-à-serveur de SasPay : filet de sécurité si le client ferme l'onglet avant
// d'être revenu sur le site. Rien du contenu reçu n'est cru : on vérifie la signature, puis on
// redemande à SasPay le statut, le montant et la devise du paiement.
//
// Le webhook ne contient pas l'utilisateur : on retrouve la session enregistrée par le serveur
// (celle dont la transaction correspond) et c'est son propriétaire qui reçoit le plan.
//
// Codes de retour : SasPay réessaie 5 fois (immédiat, +30 s, +5 min, +30 min, +2 h) si la réponse
// n'est pas 2xx.
//   - 401 : signature ou horodatage invalide
//   - 200 : traité, ou ignoré volontairement (événement non pertinent, doublon)
//   - 5xx : erreur transitoire (SasPay injoignable, paiement pas encore confirmé, base indisponible)
export async function handleWebhook(req: Request, deps: WebhookDeps): Promise<Response> {
  if (req.method !== "POST") return json({ error: "method_not_allowed" }, 405);

  const secret = deps.env("SASPAY_WEBHOOK_SECRET");
  if (!secret) {
    console.error("saspay-webhook: SASPAY_WEBHOOK_SECRET manquant");
    return json({ error: "server_error" }, 500);
  }

  const raw = await req.text();
  const valid = await verifyWebhookSignature(
    raw,
    req.headers.get("x-webhook-signature"),
    req.headers.get("x-webhook-timestamp"),
    secret,
    deps.now?.(),
  );
  if (!valid) return json({ error: "unauthorized" }, 401);

  let payload: { event?: unknown; data?: Record<string, unknown> | null };
  try {
    payload = JSON.parse(raw);
  } catch {
    return json({ error: "invalid_request" }, 400);
  }

  if (payload.event !== "transaction.success") return json({ ignored: "event" });
  const data = payload.data;
  if (!data || typeof data !== "object") return json({ error: "invalid_request" }, 400);
  // Les retraits du marchand déclenchent aussi transaction.success : seuls les encaissements comptent.
  if (typeof data.type === "string" && data.type !== "PAIEMENT") return json({ ignored: "not_a_payin" });
  if (!isUuid(data.id)) return json({ error: "invalid_request" }, 400);
  const transactionId = data.id.toLowerCase();

  const cfg = readConfig(deps.env);
  if (!cfg) {
    console.error("saspay-webhook: SASPAY_SECRET_KEY absente ou invalide");
    return json({ error: "server_error" }, 500);
  }
  const provider = providerName(cfg);

  try {
    let session = await deps.findByTransaction(provider, transactionId);
    if (!session) {
      const candidates = await deps.listPending(provider, SCAN_LIMIT);
      let unreachable = false;
      for (let i = 0; i < candidates.length && !session; i += SCAN_BATCH) {
        const results = await Promise.all(candidates.slice(i, i + SCAN_BATCH).map(async (candidate) => {
          try {
            return { candidate, state: await getSessionState(cfg, candidate.providerSessionId, deps.fetch) };
          } catch (err) {
            if (err instanceof SaspayError) return { candidate, error: err.code };
            throw err;
          }
        }));
        for (const r of results) {
          // Une session expirée ou supprimée chez SasPay (404, refus) ne doit pas bloquer les autres.
          if ("error" in r) {
            if (r.error === "unreachable") unreachable = true;
            continue;
          }
          if (r.state.transactionId?.toLowerCase() === transactionId) {
            session = r.candidate;
            break;
          }
        }
      }
      if (!session) {
        if (unreachable) return json({ error: "provider_unavailable" }, 502); // SasPay réessaiera
        if (candidates.length >= SCAN_LIMIT) {
          // Fenêtre pleine : la session cherchée est peut-être plus ancienne. On ne répond pas
          // « ignoré » (SasPay ne réessaierait plus) ; le client peut aussi revenir sur le site.
          console.error(`saspay-webhook: transaction ${transactionId} introuvable parmi ${SCAN_LIMIT} sessions récentes`);
          return json({ error: "session_not_found" }, 503);
        }
        console.error(`saspay-webhook: aucune session connue pour la transaction ${transactionId}`);
        return json({ ignored: "no_session" });
      }
    }

    const check = await confirmPayment(cfg, transactionId, session, deps.fetch);
    if (!check.ok) {
      if (check.reason === "pending") return json({ error: "not_ready" }, 503); // SasPay réessaiera
      if (check.reason === "failed") return json({ ignored: "not_success" });
      console.error(`saspay-webhook: montant ou devise inattendus pour la transaction ${transactionId}`);
      return json({ ignored: "amount_mismatch" });
    }

    const result = await deps.activatePlan({
      userId: session.userId,
      plan: check.plan,
      provider: session.provider,
      transactionId,
      amount: check.amount,
      method: PAYMENT_METHOD,
    });
    if (result.error) {
      if (result.error.includes("transaction_already_used")) {
        console.error(`saspay-webhook: transaction ${transactionId} déjà utilisée par un autre compte`);
        return json({ ignored: "already_used" });
      }
      console.error("saspay-webhook: activation impossible:", result.error);
      return json({ error: "server_error" }, 500);
    }

    const marked = await deps.markPaid(session.id, transactionId);
    if (marked.error) console.error("saspay-webhook: session non marquée payée (le plan est bien activé):", marked.error);
    return json({ ok: true });
  } catch (err) {
    if (err instanceof SaspayError) {
      console.error(`saspay-webhook: SasPay injoignable ou réponse invalide (${err.code}, ${err.status ?? "-"})`);
      return json({ error: "provider_unavailable" }, 502);
    }
    console.error("saspay-webhook: erreur inattendue:", err);
    return json({ error: "server_error" }, 500);
  }
}
