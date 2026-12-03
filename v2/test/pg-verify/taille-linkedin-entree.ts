// Point d'entrée du bundle de taille-linkedin.sh : réexporte, sans les modifier, les fonctions de
// production dont le SQL est exécuté par le harnais.
export { traiterTailleLinkedIn, enqueueTailleLinkedIn, lireCandidatsTaille } from '../../apps/worker/src/handlers/taille-linkedin.js';
export { activerSessionLinkedIn } from '@jay-reach/core';
