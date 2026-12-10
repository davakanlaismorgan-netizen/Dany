import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { errorCodeFrom, VerifyError } from '@/lib/paymentErrors';

const h = vi.hoisted(() => ({ session: { access_token: 'jwt-123' } as { access_token: string } | null }));
vi.mock('@/lib/supabase', () => ({
  supabase: { auth: { getSession: () => Promise.resolve({ data: { session: h.session } }) } },
}));

import { createSaspayCheckout, isSaspayCheckoutUrl, verifySaspayPayment } from './saspay';

const REF = '33333333-3333-4333-8333-333333333333';
const reply = (body: unknown, status = 200) => Promise.resolve(new Response(JSON.stringify(body), { status }));

beforeEach(() => {
  h.session = { access_token: 'jwt-123' };
  vi.stubEnv('VITE_SUPABASE_URL', 'https://proj.supabase.co');
});
afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

describe('isSaspayCheckoutUrl', () => {
  it('accepte uniquement https sur saspay.me et ses sous-domaines', () => {
    expect(isSaspayCheckoutUrl('https://pay.saspay.me/checkout/abc==')).toBe(true);
    for (const bad of ['http://pay.saspay.me/x', 'https://evil.example/x', 'https://saspay.me.evil.example/x', 'https://evilsaspay.me/x', 'javascript:alert(1)', '', null, 42]) {
      expect(isSaspayCheckoutUrl(bad), String(bad)).toBe(false);
    }
  });
});

describe('createSaspayCheckout', () => {
  it("appelle la fonction serveur avec le jeton et sans aucun montant ni plan", async () => {
    const fetchMock = vi.fn(() => reply({ checkout_url: 'https://pay.saspay.me/checkout/abc', session: REF }));
    vi.stubGlobal('fetch', fetchMock);
    await expect(createSaspayCheckout()).resolves.toBe('https://pay.saspay.me/checkout/abc');
    const [url, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe('https://proj.supabase.co/functions/v1/create-saspay-checkout');
    expect((init.headers as Record<string, string>).Authorization).toBe('Bearer jwt-123');
    expect(init.body).toBe('{}');
  });

  it("refuse de naviguer vers une adresse qui n'est pas SasPay, même si le serveur la renvoie", async () => {
    vi.stubGlobal('fetch', () => reply({ checkout_url: 'https://evil.example/pay' }));
    await expect(createSaspayCheckout()).rejects.toMatchObject({ code: 'server_error' });
  });

  it('traduit les erreurs du serveur et les pannes réseau', async () => {
    vi.stubGlobal('fetch', () => reply({ error: 'rate_limited' }, 429));
    await expect(createSaspayCheckout()).rejects.toMatchObject({ code: 'rate_limited' });
    vi.stubGlobal('fetch', () => reply({ error: 'provider_unavailable' }, 502));
    await expect(createSaspayCheckout()).rejects.toMatchObject({ code: 'provider_unavailable' });
    vi.stubGlobal('fetch', () => Promise.reject(new TypeError('offline')));
    await expect(createSaspayCheckout()).rejects.toMatchObject({ code: 'network' });
  });

  it('sans session de connexion : unauthorized, aucun appel réseau', async () => {
    h.session = null;
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);
    await expect(createSaspayCheckout()).rejects.toBeInstanceOf(VerifyError);
    expect(fetchMock).not.toHaveBeenCalled();
  });
});

describe('verifySaspayPayment', () => {
  it("n'envoie que la référence de session et renvoie le plan décidé par le serveur", async () => {
    const fetchMock = vi.fn(() => reply({ verified: true, plan: 'premium', expires_at: '2026-12-05T00:00:00Z' }));
    vi.stubGlobal('fetch', fetchMock);
    await expect(verifySaspayPayment(REF)).resolves.toEqual({ plan: 'premium', expiresAt: '2026-12-05T00:00:00Z' });
    const [url, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe('https://proj.supabase.co/functions/v1/verify-saspay');
    expect(JSON.parse(String(init.body))).toEqual({ session: REF });
  });

  it("paiement en attente (HTTP 202, verified:false) : erreur payment_pending, pas un succès", async () => {
    vi.stubGlobal('fetch', () => reply({ verified: false, error: 'payment_pending' }, 202));
    await expect(verifySaspayPayment(REF)).rejects.toMatchObject({ code: 'payment_pending' });
  });

  it('un serveur qui répond 200 sans verified:true n\'active rien', async () => {
    vi.stubGlobal('fetch', () => reply({ plan: 'premium' }));
    await expect(verifySaspayPayment(REF)).rejects.toMatchObject({ code: 'server_error' });
  });

  it('traduit les refus connus', async () => {
    for (const code of ['payment_not_successful', 'amount_mismatch', 'already_used', 'unknown_session'] as const) {
      vi.stubGlobal('fetch', () => reply({ verified: false, error: code }, 400));
      await expect(verifySaspayPayment(REF)).rejects.toMatchObject({ code });
    }
  });
});

describe('errorCodeFrom', () => {
  it('tout code inconnu devient server_error', () => {
    expect(errorCodeFrom('already_used')).toBe('already_used');
    expect(errorCodeFrom('quelque_chose_dinconnu')).toBe('server_error');
    expect(errorCodeFrom(undefined)).toBe('server_error');
  });
});
