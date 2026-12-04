// Point d'entrée du bundle de accroche-essai.sh : les fonctions de production que le harnais exécute.
export { dependancesAccrocheReelles } from '../../apps/worker/src/handlers/accroche.js';
export { executerCommande } from '../../apps/worker/src/handlers/accroche-essai.js';
export { lireContexteEssai, lireInscriptionsPourEssai, lirePremiereEtapeAMessage } from '../../packages/core/src/fonctions/accroches.js';
export { prendreCreditAnthropic } from '../../apps/worker/src/handlers/fiche-post.js';
