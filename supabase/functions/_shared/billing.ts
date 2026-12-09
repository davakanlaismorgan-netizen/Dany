// Logique de facturation commune à tous les prestataires de paiement (prix, validations,
// activation du plan). Aucun appel réseau ici : ce module ne dépend d'aucun prestataire.

export const CURRENCY = "XOF";

// SOURCE DE VÉRITÉ des prix côté serveur (à garder identique à src/lib/plans.ts).
// Le plan est déduit du montant réellement payé : le client ne choisit jamais son plan.
export const PLAN_PRICES_XOF = { premium: 17900 } as const;
export type PaidPlan = keyof typeof PLAN_PRICES_XOF;

export function planForAmount(amount: unknown): PaidPlan | null {
  if (typeof amount !== "number" || !Number.isInteger(amount)) return null;
  for (const [plan, price] of Object.entries(PLAN_PRICES_XOF)) {
    if (price === amount) return plan as PaidPlan;
  }
  return null;
}

const TRANSACTION_ID_RE = /^[A-Za-z0-9_-]{4,64}$/;
export function isValidTransactionId(v: unknown): v is string {
  return typeof v === "string" && TRANSACTION_ID_RE.test(v);
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
export function isUuid(v: unknown): v is string {
  return typeof v === "string" && UUID_RE.test(v);
}

// Comparaison en temps constant (évite de révéler le secret par mesure de durée).
export function safeEqual(a: string, b: string): boolean {
  const enc = new TextEncoder();
  const x = enc.encode(a);
  const y = enc.encode(b);
  let diff = x.length ^ y.length;
  const len = Math.max(x.length, y.length);
  for (let i = 0; i < len; i++) diff |= (x[i] ?? 0) ^ (y[i] ?? 0);
  return diff === 0;
}

export interface ActivatePlanArgs {
  userId: string;
  plan: PaidPlan;
  provider: string;
  transactionId: string;
  amount: number;
  method: string;
}

// Résultat de l'activation (implémentée avec supabase.rpc('activate_plan') dans index.ts).
export interface ActivatePlanResult {
  expiresAt: string | null;
  error: string | null;
}
export type ActivatePlan = (args: ActivatePlanArgs) => Promise<ActivatePlanResult>;
