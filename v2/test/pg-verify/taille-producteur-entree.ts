// Point d'entrée du bundle de taille-producteur.sh : réexporte, sans les modifier, les fonctions de
// production dont le SQL est exécuté par le harnais.
export { sqlPairesEligibles } from '../../apps/worker/src/producer.js';
export { lireCandidatsTaille, traiterTailleLinkedIn } from '../../apps/worker/src/handlers/taille-linkedin.js';
export { compterRetenuesParPost } from '../../packages/core/src/linkedin/accroche-post.js';
