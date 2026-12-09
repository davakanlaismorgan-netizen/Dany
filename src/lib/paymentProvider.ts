// Prestataire de paiement utilisé par l'interface. VITE_PAYMENT_PROVIDER=saspay bascule sur SasPay ;
// toute autre valeur (ou l'absence de la variable) garde KKiaPay, pour qu'un déploiement ne change
// jamais de prestataire par accident. Le serveur reste la seule autorité sur le montant et le plan.
export type PaymentProvider = 'kkiapay' | 'saspay';

export const PAYMENT_PROVIDER: PaymentProvider =
  import.meta.env.VITE_PAYMENT_PROVIDER === 'saspay' ? 'saspay' : 'kkiapay';

export const PROVIDER_LABEL = PAYMENT_PROVIDER === 'saspay' ? 'SasPay' : 'KKiaPay';
