# Facturation : exploitation

Paiement **ponctuel d'un mois** (17 900 FCFA), sans renouvellement automatique. L'accès Premium est accordé uniquement par `activate_plan`, appelée par les fonctions `verify-kkiapay` (retour navigateur) et `kkiapay-webhook` (serveur à serveur) après vérification auprès de KKiaPay.

## Tester en sandbox (avant la production)
1. Secrets de la fonction : `KKIAPAY_SANDBOX=true` + clés **sandbox** ; front : `VITE_KKIAPAY_SANDBOX=true` + clé publique sandbox.
2. Payer avec un numéro de test fourni par KKiaPay (voir leur documentation sandbox).
3. Vérifier : bandeau « Premium activé » ; ligne dans Paramètres > Facturation (référence suffixée « (test) ») ; `select * from payments;` avec `provider = 'kkiapay-sandbox'`.
4. Rejouer la même référence depuis un autre compte : doit afficher « déjà utilisée ».
5. Repasser en production : `KKIAPAY_SANDBOX` absent ou `false`, clés live, `VITE_KKIAPAY_SANDBOX=false`, puis redéployer fonctions **et** front.

## SasPay (si `VITE_PAYMENT_PROVIDER=saspay`)
Même principe : `activate_plan` n'est appelée que par `verify-saspay` (retour navigateur) et `saspay-webhook` (serveur à serveur), après avoir relu chez SasPay le statut `SUCCESS`, le montant demandé et la devise, et les avoir comparés à la session enregistrée par le serveur (`checkout_sessions`).
- Tester : clé `sk_test_...` **avec** `SASPAY_ALLOW_SANDBOX=true` (sans cet indicateur la clé de test est refusée), payer sur la page SasPay avec les moyens de test de leur documentation. Vérifier : bandeau « Premium activé » ; `select * from payments;` avec `provider = 'saspay-sandbox'` et `method = 'online'` ; `select status, transaction_id from checkout_sessions;` passe à `paid`.
- Fermer l'onglet juste après le paiement : le plan doit s'activer via le webhook (vérifiez dans les journaux de `saspay-webhook`).
- Production : clé `sk_live_...` ; le fournisseur enregistré devient `saspay`.
- Remboursement : rembourser dans le tableau de bord SasPay, puis `select public.revoke_payment('saspay', '<ID_TRANSACTION>');` (identifiant visible dans `payments.transaction_id`).
- Limitation de débit : 10 créations de page de paiement et 10 vérifications par utilisateur et par 10 minutes (compteur commun, HTTP 429 ensuite).
- Webhook : SasPay n'indique pas l'utilisateur dans la notification. La fonction retrouve la session parmi les 30 plus récentes encore non payées (24 h) ; si la fenêtre est pleine sans correspondance elle répond 503 pour que SasPay réessaie, et le client peut aussi revenir sur le site (`/pricing?checkout=...`) ou recliquer sur « Réessayer la vérification ».
- À confirmer avec SasPay lors de la recette : (1) que les pages de paiement de test sont bien sous `*.saspay.me` (sinon la redirection est refusée, par sécurité) ; (2) que chaque relance du webhook est re-signée avec un horodatage neuf (la tolérance est de 5 minutes) ; (3) que `data.id` du webhook est bien l'identifiant utilisable avec `/payments/{id}/verify/`.
- Le webhook est public (SasPay ne peut pas envoyer de jeton Supabase) : il est protégé par la signature HMAC-SHA256 et refuse toute notification de plus de 5 minutes.

## Rembourser un client
1. Rembourser dans le tableau de bord KKiaPay.
2. Dans le SQL Editor Supabase : `select public.revoke_payment('kkiapay', '<ID_TRANSACTION>');`
   - retire un mois d'accès ; si l'échéance est dépassée, le compte repasse immédiatement en gratuit ;
   - idempotent (un second appel ne retire rien de plus) ; les données de l'utilisateur sont conservées ;
   - la ligne de paiement reste (comptabilité) avec `refunded_at` renseigné et apparaît « Remboursé » chez le client.
3. Prévenir le client par email.

## Limitation de débit
`verify-kkiapay` accepte 10 tentatives par utilisateur et par 10 minutes (HTTP 429 ensuite). Si la base est indisponible, la fonction refuse (échec fermé).

## Non couvert
Pas de reçus automatiques, ni de rappel d'expiration par email (l’envoi par Brevo existe déjà pour les invitations d’équipe, voir EQUIPE.md ; il reste à l’étendre à ces cas). La politique de remboursement des CGU est un texte de travail à valider.
