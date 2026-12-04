// Point d'entrée du bundle de accroche-balayage.sh : les fonctions de production que le harnais exécute.
export { balayerAccroches, dependancesAccrocheReelles, traiterEcritureAccroche } from '../../apps/worker/src/handlers/accroche.js';
export { registerQueues } from '../../apps/worker/src/runtime.js';
export {
  lireContexteEcriture,
  lireEtapesAvecAccroche,
  ecrireAccroche,
  terminerAccrocheSansTexte,
  repousserAccrocheAuLendemain,
} from '../../packages/core/src/fonctions/accroches.js';
export { validerPost, rejeterPost, compterPostsAValiderDeCampagne } from '../../packages/core/src/fonctions/posts.js';
export { envoiRetenuParUnPost } from '../../packages/core/src/linkedin/accroche-post.js';
