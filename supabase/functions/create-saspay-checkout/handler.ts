import { buildCors, jsonResponse } from "../_shared/http.ts";
import { CURRENCY, PLAN_PRICES_XOF, type PaidPlan } from "../_shared/billing.ts";
import { createCheckoutSession, providerName, readConfig, SaspayError } from "../_shared/saspay.ts";

export interface CreateUser {
  id: string;
  email: string | null;
  fullName: string | null;
}

export interface NewSession {
  id: string;
  userId: string;
  provider: string;
  providerSessionId: string;
  plan: PaidPlan;
  amount: number;
  currency: string;
}

export interface CreateDeps {
  env: (key: string) => string | undefined;
  fetch: typeof fetch;
  newId: () => string;
  // Renvoie l'utilisateur authentifié par le jeton, ou null.
  getUser: (authHeader: string) => Promise<CreateUser | null>;
  // Limitation de débit par utilisateur : false si la limite est atteinte. Peut lever (échec = refus).
  allowAttempt: (userId: string) => Promise<boolean>;
  saveSession: (s: NewSession) => Promise<{ error: string | null }>;
}

// Adresse du site vers laquelle SasPay renvoie le client après paiement. Elle ne vient JAMAIS du
// corps de la requête : variable SITE_URL, ou à défaut l'origine du navigateur si elle figure dans
// ALLOWED_ORIGINS (déjà filtrée par buildCors).
function siteUrl(env: CreateDeps["env"], cors: Record<string, string>): string | null {
  const raw = env("SITE_URL")?.trim() || cors["Access-Control-Allow-Origin"];
  if (!raw) return null;
  try {
    const url = new URL(raw);
    if (url.protocol !== "https:" && url.hostname !== "localhost") return null;
    return url.origin;
  } catch {
    return null;
  }
}

// Crée la page de paiement SasPay du plan Premium. Le client n'envoie rien : le plan, le montant
// et la devise sont ceux du serveur, enregistrés avant la redirection pour être contrôlés ensuite.
export async function handleCreate(req: Request, deps: CreateDeps): Promise<Response> {
  const cors = buildCors(req, deps.env("ALLOWED_ORIGINS"));
  if (req.method === "OPTIONS") return new Response(null, { status: 204, headers: cors });
  if (req.method !== "POST") return jsonResponse(cors, { error: "method_not_allowed" }, 405);

  const authHeader = req.headers.get("Authorization");
  const user = authHeader ? await deps.getUser(authHeader) : null;
  if (!user) return jsonResponse(cors, { error: "unauthorized" }, 401);
  if (!user.email) return jsonResponse(cors, { error: "email_required" }, 400);

  let allowed: boolean;
  try {
    allowed = await deps.allowAttempt(user.id);
  } catch (e) {
    console.error("create-saspay-checkout: limitation de débit indisponible:", e);
    return jsonResponse(cors, { error: "server_error" }, 500); // on échoue fermé
  }
  if (!allowed) {
    return new Response(JSON.stringify({ error: "rate_limited" }), {
      status: 429,
      headers: { ...cors, "Content-Type": "application/json", "Retry-After": "600" },
    });
  }

  const cfg = readConfig(deps.env);
  if (!cfg) {
    console.error("create-saspay-checkout: SASPAY_SECRET_KEY absente ou invalide");
    return jsonResponse(cors, { error: "server_error" }, 500);
  }
  const site = siteUrl(deps.env, cors);
  if (!site) {
    console.error("create-saspay-checkout: SITE_URL absente et origine non autorisée");
    return jsonResponse(cors, { error: "server_error" }, 500);
  }

  const plan: PaidPlan = "premium";
  const amount = PLAN_PRICES_XOF[plan];
  const ref = deps.newId();
  const name = user.fullName?.trim() || user.email.split("@")[0];

  let session;
  try {
    session = await createCheckoutSession(cfg, {
      amount,
      currency: CURRENCY,
      description: "DAS Premium - 1 mois",
      customerEmail: user.email,
      customerName: name,
      returnUrl: `${site}/pricing?checkout=${ref}`,
      metadata: { user_id: user.id, plan, ref },
    }, deps.fetch);
  } catch (err) {
    if (err instanceof SaspayError) {
      console.error(`create-saspay-checkout: SasPay a refusé ou est injoignable (${err.code}, ${err.status ?? "-"})`);
      return jsonResponse(cors, { error: "provider_unavailable" }, 502);
    }
    throw err;
  }

  const saved = await deps.saveSession({
    id: ref,
    userId: user.id,
    provider: providerName(cfg),
    providerSessionId: session.id,
    plan,
    amount,
    currency: CURRENCY,
  });
  if (saved.error) {
    console.error("create-saspay-checkout: enregistrement de la session impossible:", saved.error);
    return jsonResponse(cors, { error: "server_error" }, 500);
  }

  return jsonResponse(cors, { checkout_url: session.checkoutUrl, session: ref });
}
