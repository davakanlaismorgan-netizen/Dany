// Erreurs de confirmation d'un paiement, communes à tous les prestataires.
export type VerifyErrorCode =
  | 'unauthorized'
  | 'invalid_request'
  | 'payment_not_successful'
  | 'payment_pending'
  | 'amount_mismatch'
  | 'already_used'
  | 'unknown_session'
  | 'provider_mismatch'
  | 'email_required'
  | 'provider_unavailable'
  | 'rate_limited'
  | 'server_error'
  | 'network';

export class VerifyError extends Error {
  constructor(public code: VerifyErrorCode) {
    super(code);
  }
}

const KNOWN_CODES: VerifyErrorCode[] = [
  'unauthorized', 'invalid_request', 'payment_not_successful', 'payment_pending', 'amount_mismatch',
  'already_used', 'unknown_session', 'provider_mismatch', 'email_required', 'provider_unavailable',
  'rate_limited', 'server_error',
];

// Code d'erreur renvoyé par une fonction serveur ; tout code inconnu devient « server_error ».
export function errorCodeFrom(value: unknown): VerifyErrorCode {
  return KNOWN_CODES.find((c) => c === value) ?? 'server_error';
}
