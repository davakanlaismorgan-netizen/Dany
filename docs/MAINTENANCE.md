# Maintenance et dette technique connue

## Dépendances
Mises à jour compatibles appliquées (`npm update`). **Montées de version majeures volontairement non incluses** : chacune doit être une PR séparée, testée seule (la CI et les 68+ tests servent de filet) :

| Paquet | Actuel → dernier | Remarque |
|---|---|---|
| vite / @vitejs/plugin-react / vitest | 5 → 8 / 4 → 6 / 3 → 5 | à faire ensemble |
| react / react-dom / @types | 18 → 19 | vérifier recharts et lucide |
| tailwindcss | 3 → 4 | migration de configuration |
| eslint / @eslint/js / typescript | 9 → 10 / 5.6 → 7 | |
| lucide-react | 0.446 → 1.x | icônes renommées possibles |

Les anciennes alertes `npm audit` venaient uniquement du SDK `kkiapay`, qui a été retiré avec KKiaPay : relancez `npm audit` pour vérifier l'état actuel.

## Code
- `SettingsPage.tsx` (~560 lignes) reste à découper en un composant par onglet.
- L'assistant IA est réel (`docs/ASSISTANT.md`) : ne jamais perdre `AI_KEY_ENCRYPTION_SECRET`. Les rapports sont réels (`docs/RAPPORTS.md`).
- Excel (.xlsx) non pris en charge à l'import (CSV/JSON uniquement).
- Le traitement serveur des fichiers n'a pas été éprouvé sur de gros fichiers avec les limites réelles d'une edge function Supabase.
