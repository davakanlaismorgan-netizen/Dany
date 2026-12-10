import { supabase } from '@/lib/supabase';
import { errorCodeFrom, VerifyError } from '@/lib/paymentErrors';

// La page de paiement est hébergée par SasPay : on ne navigue jamais vers une autre adresse,
// même si la réponse du serveur était altérée (défense en profondeur, le serveur filtre déjà).
export function isSaspayCheckoutUrl(value: unknown): value is string {
  if (typeof value !== 'string') return false;
  try {
    const url = new URL(value);
    return url.protocol === 'https:' && (url.hostname === 'saspay.me' || url.hostname.endsWith('.saspay.me'));
  } catch {
    return false;
  }
}

async function callFunction(name: string, payload: unknown): Promise<{ response: Response; body: Record<string, unknown> }> {
  const { data: { session } } = await supabase.auth.getSession();
  if (!session) throw new VerifyError('unauthorized');

  let response: Response;
  try {
    response = await fetch(`${import.meta.env.VITE_SUPABASE_URL}/functions/v1/${name}`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${session.access_token}`,
      },
      body: JSON.stringify(payload),
    });
  } catch {
    throw new VerifyError('network');
  }
  const body = await response.json().catch(() => ({}));
  return { response, body: body && typeof body === 'object' ? body as Record<string, unknown> : {} };
}

// Demande au serveur de créer la page de paiement du plan Premium. Le client n'envoie rien : le
// montant, la devise et le plan sont fixés par le serveur.
export async function createSaspayCheckout(): Promise<string> {
  const { response, body } = await callFunction('create-saspay-checkout', {});
  if (!response.ok || !isSaspayCheckoutUrl(body.checkout_url)) throw new VerifyError(errorCodeFrom(body.error));
  return body.checkout_url;
}

// Demande au serveur de confirmer le paiement auprès de SasPay. Le client n'envoie que la référence
// de sa session : le statut, le montant et le plan sont déterminés côté serveur.
export async function verifySaspayPayment(sessionRef: string): Promise<{ plan: string; expiresAt: string | null }> {
  const { response, body } = await callFunction('verify-saspay', { session: sessionRef });
  if (!response.ok || body.verified !== true) throw new VerifyError(errorCodeFrom(body.error));
  return { plan: String(body.plan), expiresAt: typeof body.expires_at === 'string' ? body.expires_at : null };
}
