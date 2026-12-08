// Point d'entrée du bundle de sequence-supprimer.sh : réexporte, sans les modifier, les fonctions de
// production que le harnais exécute.
export {
  tickDueEnrollments,
  reprendreAbsencesEchues,
  mettreEnPauseSurEtape,
  ecrireSousVerrou,
  reprendreInscriptionsSansCoordonnee,
} from '../../apps/worker/src/handlers/sequence.js';
export { arreterSequenceDeLaLigne } from '../../apps/worker/src/handlers/envoi-linkedin.js';
export { echeanceEtapeSuivante } from '../../packages/core/src/sequencer/scheduling.js';
// Tâche 3 : les fonctions du cœur appelées par le web (reprise d'une inscription, relance d'un envoi LinkedIn).
export { reprendreInscription } from '../../packages/core/src/fonctions/sequence.js';
export { relancerEnvoi } from '../../packages/core/src/fonctions/file-du-jour.js';
export { actionIdempotencyKey } from '../../packages/core/src/sequencer/actions.js';
// Tâche 4 : la suppression elle-même et les instructions de production que le harnais rejoue à la main
// (sections B : ordres d'entrelacement forcés).
export * as supprimer from '../../packages/core/src/fonctions/sequence.js';
export { SQL_GELER_CORPS_EMAIL } from '../../apps/worker/src/handlers/email-salesblink.js';
export { SQL_ENFILER_ACTION_LINKEDIN } from '../../apps/worker/src/db.js';
export { SQL_RECLAMER_ACTION, enregistrerResultat } from '../../packages/core/src/linkedin/file.js';
export { cloreDepartReel, avancerApresRejeuParti } from '../../packages/core/src/sequencer/echeance.js';
