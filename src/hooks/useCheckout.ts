import { useCallback, useEffect, useRef, useState } from 'react';
import { useLocation, useNavigate } from 'react-router-dom';
import { useAuth } from '@/context/AuthContext';
import { openPaymentWidget, verifyTransaction } from '@/lib/kkiapay';
import { VerifyError } from '@/lib/paymentErrors';
import { PAYMENT_PROVIDER } from '@/lib/paymentProvider';
import { createSaspayCheckout, verifySaspayPayment } from '@/lib/saspay';
import { PREMIUM_PRICE_XOF } from '@/lib/plans';
import { reportError } from '@/lib/report';

export type CheckoutStatus =
  | 'idle'
  | 'paying'        // widget KKiaPay ouvert, ou redirection vers la page de paiement SasPay
  | 'verifying'     // paiement effectué, confirmation serveur en cours
  | 'success'
  | 'failed'        // paiement refusé / annulé / montant invalide
  | 'unverified'    // payé, mais confirmation impossible pour l'instant (réseau, serveur, attente) : réessayable
  | 'already_used'; // référence déjà utilisée sur un autre compte

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

// Flux d'achat Premium partagé par la page Tarifs et les Paramètres.
//   - KKiaPay : widget dans la page, puis confirmation de la référence de transaction.
//   - SasPay : le serveur crée la page de paiement, le client y est redirigé puis revient sur
//     /pricing?checkout=<référence de session> où le paiement est confirmé côté serveur.
export function useCheckout() {
  const { user, profile, refreshProfile } = useAuth();
  const navigate = useNavigate();
  const location = useLocation();
  const [status, setStatus] = useState<CheckoutStatus>('idle');
  const [reference, setReference] = useState<string | null>(null);
  const returnHandled = useRef(false);

  // `ref` : identifiant de transaction (KKiaPay) ou référence de la session de paiement (SasPay).
  const verify = useCallback(async (ref: string) => {
    setReference(ref);
    setStatus('verifying');
    try {
      if (PAYMENT_PROVIDER === 'saspay') await verifySaspayPayment(ref);
      else await verifyTransaction(ref);
      await refreshProfile();
      setStatus('success');
    } catch (err) {
      if (err instanceof VerifyError && err.code === 'already_used') setStatus('already_used');
      else if (err instanceof VerifyError && ['payment_not_successful', 'amount_mismatch'].includes(err.code)) setStatus('failed');
      else if (err instanceof VerifyError && err.code === 'payment_pending') setStatus('unverified'); // attente normale, pas une erreur
      else {
        reportError(err, { where: 'useCheckout.verify' });
        setStatus('unverified');
      }
    }
  }, [refreshProfile]);

  // Retour de la page de paiement SasPay : la référence de session est dans l'adresse.
  useEffect(() => {
    if (PAYMENT_PROVIDER !== 'saspay' || !user || returnHandled.current) return;
    const params = new URLSearchParams(location.search);
    const ref = params.get('checkout');
    if (!ref || !UUID_RE.test(ref)) return;
    returnHandled.current = true;
    // On retire le paramètre : un rechargement de la page ne relance pas la vérification.
    params.delete('checkout');
    const search = params.toString();
    navigate({ pathname: location.pathname, search: search ? `?${search}` : '' }, { replace: true });
    void verify(ref);
  }, [user, location.pathname, location.search, navigate, verify]);

  // Retour arrière depuis la page de paiement (page restaurée depuis le cache) : on ne reste pas bloqué.
  useEffect(() => {
    const onShow = (e: PageTransitionEvent) => {
      if (e.persisted) setStatus((s) => (s === 'paying' ? 'idle' : s));
    };
    window.addEventListener('pageshow', onShow);
    return () => window.removeEventListener('pageshow', onShow);
  }, []);

  const start = useCallback((opts?: { phone?: string }) => {
    if (!user) {
      // Pas de paiement sans compte : on ramène l'utilisateur ici après connexion.
      navigate('/auth/login', { state: { from: '/pricing' } });
      return;
    }
    setReference(null);
    setStatus('paying');

    if (PAYMENT_PROVIDER === 'saspay') {
      void (async () => {
        try {
          window.location.assign(await createSaspayCheckout());
        } catch (err) {
          reportError(err, { where: 'useCheckout.open' });
          setStatus('failed');
        }
      })();
      return;
    }

    try {
      openPaymentWidget({
        amount: PREMIUM_PRICE_XOF,
        userId: user.id,
        email: user.email,
        fullname: profile?.full_name ?? (user.user_metadata?.full_name as string | undefined),
        phone: opts?.phone,
        onSuccess: (transactionId) => { void verify(transactionId); },
        onFailed: () => setStatus('failed'),
        // Fermeture du widget sans paiement : on revient à l'état initial (sans écraser un succès).
        onClose: () => setStatus((s) => (s === 'paying' ? 'idle' : s)),
      });
    } catch (err) {
      reportError(err, { where: 'useCheckout.open' });
      setStatus('failed');
    }
  }, [user, profile?.full_name, navigate, verify]);

  const retry = useCallback(() => {
    if (reference) void verify(reference);
  }, [reference, verify]);

  return { status, reference, start, retry, busy: status === 'paying' || status === 'verifying' };
}
