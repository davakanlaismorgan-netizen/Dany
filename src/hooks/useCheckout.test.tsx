import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, renderHook, waitFor } from '@testing-library/react';
import { MemoryRouter, useLocation } from 'react-router-dom';
import type { ReactNode } from 'react';

const REF = '33333333-3333-4333-8333-333333333333';

const h = vi.hoisted(() => ({
  refreshProfile: vi.fn(() => Promise.resolve()),
  createSaspayCheckout: vi.fn(),
  verifySaspayPayment: vi.fn(),
  verifyTransaction: vi.fn(),
  openPaymentWidget: vi.fn(),
  reportError: vi.fn(),
  user: { id: 'u1', email: 'awa@example.com', user_metadata: {} } as unknown,
}));

vi.mock('@/context/AuthContext', () => ({
  useAuth: () => ({ user: h.user, profile: null, refreshProfile: h.refreshProfile }),
}));
vi.mock('@/lib/saspay', () => ({ createSaspayCheckout: h.createSaspayCheckout, verifySaspayPayment: h.verifySaspayPayment }));
vi.mock('@/lib/kkiapay', () => ({ openPaymentWidget: h.openPaymentWidget, verifyTransaction: h.verifyTransaction }));
vi.mock('@/lib/report', () => ({ reportError: h.reportError }));

// Le prestataire est lu au chargement du module : on le fixe, on recharge le hook, PUIS on prépare
// les mocks avec la classe d'erreur du même chargement (sinon instanceof échoue).
async function prepare(provider: 'saspay' | 'kkiapay') {
  vi.resetModules();
  vi.stubEnv('VITE_PAYMENT_PROVIDER', provider);
  const { useCheckout } = await import('./useCheckout');
  const { VerifyError } = await import('@/lib/paymentErrors');
  return { useCheckout, VerifyError };
}

function mount(useCheckout: () => ReturnType<typeof import('./useCheckout').useCheckout>, url: string) {
  const wrapper = ({ children }: { children: ReactNode }) => <MemoryRouter initialEntries={[url]}>{children}</MemoryRouter>;
  return renderHook(() => ({ checkout: useCheckout(), loc: useLocation() }), { wrapper });
}

beforeEach(() => {
  h.user = { id: 'u1', email: 'awa@example.com', user_metadata: {} };
  for (const f of [h.createSaspayCheckout, h.verifySaspayPayment, h.verifyTransaction, h.openPaymentWidget, h.reportError, h.refreshProfile]) f.mockReset();
  h.refreshProfile.mockResolvedValue(undefined);
});
afterEach(() => {
  cleanup();
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

describe('useCheckout avec SasPay', () => {
  it("au retour de la page de paiement : confirme la session côté serveur et retire le paramètre de l'adresse", async () => {
    const { useCheckout } = await prepare('saspay');
    h.verifySaspayPayment.mockResolvedValue({ plan: 'premium', expiresAt: null });
    const { result } = mount(useCheckout, `/pricing?checkout=${REF}`);
    await waitFor(() => expect(result.current.checkout.status).toBe('success'));
    expect(h.verifySaspayPayment).toHaveBeenCalledTimes(1);
    expect(h.verifySaspayPayment).toHaveBeenCalledWith(REF);
    expect(h.refreshProfile).toHaveBeenCalled();
    expect(result.current.loc.pathname).toBe('/pricing');
    expect(result.current.loc.search).toBe('');
    expect(h.verifyTransaction).not.toHaveBeenCalled();
  });

  it("conserve les autres paramètres de l'adresse", async () => {
    const { useCheckout } = await prepare('saspay');
    h.verifySaspayPayment.mockResolvedValue({ plan: 'premium', expiresAt: null });
    const { result } = mount(useCheckout, `/pricing?lang=fr&checkout=${REF}`);
    await waitFor(() => expect(result.current.checkout.status).toBe('success'));
    expect(result.current.loc.search).toBe('?lang=fr');
  });

  it("paiement encore en attente : statut « unverified » réessayable, sans alerte d'erreur", async () => {
    const { useCheckout, VerifyError } = await prepare('saspay');
    h.verifySaspayPayment
      .mockRejectedValueOnce(new VerifyError('payment_pending'))
      .mockResolvedValueOnce({ plan: 'premium', expiresAt: null });
    const { result } = mount(useCheckout, `/pricing?checkout=${REF}`);
    await waitFor(() => expect(result.current.checkout.status).toBe('unverified'));
    expect(result.current.checkout.reference).toBe(REF);
    expect(h.reportError).not.toHaveBeenCalled();

    act(() => result.current.checkout.retry());
    await waitFor(() => expect(result.current.checkout.status).toBe('success'));
    expect(h.verifySaspayPayment).toHaveBeenLastCalledWith(REF);
  });

  it('refus du serveur : « failed » ; transaction déjà utilisée : « already_used »', async () => {
    const { useCheckout, VerifyError } = await prepare('saspay');
    h.verifySaspayPayment.mockRejectedValue(new VerifyError('amount_mismatch'));
    const a = mount(useCheckout, `/pricing?checkout=${REF}`);
    await waitFor(() => expect(a.result.current.checkout.status).toBe('failed'));
    cleanup();

    h.verifySaspayPayment.mockRejectedValue(new VerifyError('already_used'));
    const b = mount(useCheckout, `/pricing?checkout=${REF}`);
    await waitFor(() => expect(b.result.current.checkout.status).toBe('already_used'));
  });

  it("panne réseau ou serveur : « unverified » réessayable ET signalée", async () => {
    const { useCheckout, VerifyError } = await prepare('saspay');
    h.verifySaspayPayment.mockRejectedValue(new VerifyError('provider_unavailable'));
    const { result } = mount(useCheckout, `/pricing?checkout=${REF}`);
    await waitFor(() => expect(result.current.checkout.status).toBe('unverified'));
    expect(h.reportError).toHaveBeenCalledTimes(1);
  });

  it("ignore une référence qui n'est pas un UUID, et n'agit pas sans utilisateur connecté", async () => {
    const { useCheckout } = await prepare('saspay');
    mount(useCheckout, '/pricing?checkout=../../etc');
    cleanup();
    h.user = null;
    mount(useCheckout, `/pricing?checkout=${REF}`);
    await new Promise((r) => setTimeout(r, 20));
    expect(h.verifySaspayPayment).not.toHaveBeenCalled();
  });

  it('start : crée la page de paiement puis y redirige le navigateur', async () => {
    const { useCheckout } = await prepare('saspay');
    const assign = vi.fn();
    vi.stubGlobal('location', { assign, href: '', search: '' });
    h.createSaspayCheckout.mockResolvedValue('https://pay.saspay.me/checkout/abc');
    const { result } = mount(useCheckout, '/pricing');
    act(() => result.current.checkout.start());
    expect(result.current.checkout.status).toBe('paying');
    await waitFor(() => expect(assign).toHaveBeenCalledWith('https://pay.saspay.me/checkout/abc'));
    expect(h.openPaymentWidget).not.toHaveBeenCalled();
  });

  it('start : échec de création => « failed », aucune redirection', async () => {
    const { useCheckout, VerifyError } = await prepare('saspay');
    const assign = vi.fn();
    vi.stubGlobal('location', { assign, href: '', search: '' });
    h.createSaspayCheckout.mockRejectedValue(new VerifyError('provider_unavailable'));
    const { result } = mount(useCheckout, '/pricing');
    act(() => result.current.checkout.start());
    await waitFor(() => expect(result.current.checkout.status).toBe('failed'));
    expect(assign).not.toHaveBeenCalled();
    expect(h.reportError).toHaveBeenCalled();
  });
});

describe('useCheckout par défaut (KKiaPay)', () => {
  it("n'utilise pas SasPay : le paramètre checkout est ignoré et start ouvre le widget KKiaPay", async () => {
    const { useCheckout } = await prepare('kkiapay');
    const { result } = mount(useCheckout, `/pricing?checkout=${REF}`);
    await new Promise((r) => setTimeout(r, 20));
    expect(h.verifySaspayPayment).not.toHaveBeenCalled();
    expect(result.current.loc.search).toBe(`?checkout=${REF}`);

    act(() => result.current.checkout.start());
    expect(h.openPaymentWidget).toHaveBeenCalledTimes(1);
    expect(h.openPaymentWidget.mock.calls[0][0]).toMatchObject({ amount: 17900, userId: 'u1' });
    expect(h.createSaspayCheckout).not.toHaveBeenCalled();
  });

  it('seule la valeur exacte « saspay » bascule le prestataire', async () => {
    for (const [value, expected] of [['', 'kkiapay'], ['SASPAY', 'kkiapay'], ['autre', 'kkiapay'], ['saspay', 'saspay']] as const) {
      vi.resetModules();
      vi.stubEnv('VITE_PAYMENT_PROVIDER', value);
      const mod = await import('@/lib/paymentProvider');
      expect(mod.PAYMENT_PROVIDER, value).toBe(expected);
      expect(mod.PROVIDER_LABEL).toBe(expected === 'saspay' ? 'SasPay' : 'KKiaPay');
    }
  });
});
