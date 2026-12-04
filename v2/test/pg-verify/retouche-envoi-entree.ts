// Point d'entrée du bundle de retouche-envoi.sh : réexporte, sans les modifier, les fonctions et les
// constantes SQL de production que les sections de preuve rejouent (jamais une copie dans le test).
export { retoucherEnvoi, SQL_RETOUCHER_ENVOI, SQL_RETOUCHER_ET_APPROUVER, SQL_RETOUCHER_ACCROCHE_ABSENTE } from '../../packages/core/src/fonctions/retouche-envoi.js';
export { apercuEnvoi, relancerEnvoi, reporterEnvoi, approuverEnvoi } from '../../packages/core/src/fonctions/file-du-jour.js';
export { ErreurConflit, listerFileDuJour } from '../../packages/core/src/fonctions/campagnes.js';
export { reprendreInscription } from '../../packages/core/src/fonctions/sequence.js';
export { actionIdempotencyKey } from '../../packages/core/src/sequencer/actions.js';
export {
  reclamerProchaineAction,
  remettreActionEnAttente,
  reglerMessagePasEncoreRelation,
  SQL_RECLAMER_ACTION,
  enregistrerResultat,
} from '../../packages/core/src/linkedin/file.js';
export { runLinkedInDispatch } from '../../apps/worker/src/handlers/dispatch.js';
export { SQL_ENFILER_ACTION_LINKEDIN } from '../../apps/worker/src/db.js';
export {
  rejouerActionsLinkedInEnAttente,
  rejouerActionsLinkedInReprises,
  mettreEnPauseActionsLinkedInOrphelines,
} from '../../apps/worker/src/traitements.js';
export { arreterSequenceDeLaLigne } from '../../apps/worker/src/handlers/envoi-linkedin.js';
export { envoyerEmailSalesBlink, SQL_GELER_CORPS_EMAIL, SQL_RENDRE_CREDIT_EMAIL } from '../../apps/worker/src/handlers/email-salesblink.js';
export { ErreurSalesBlink } from '../../packages/providers/src/outreach/index.js';
