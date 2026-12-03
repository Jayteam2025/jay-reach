// Point d'entree du bundle de ajout-manuel.sh : reexporte, sans les modifier, les fonctions de production
// dont le SQL est execute par le harnais.
export { enqueueDiscoverForActiveSources, enqueueRequestedRuns, enqueueLinkedInTours } from '../../apps/worker/src/producer.js';
export { sourceManuelleDeCampagne, lancerPassage, lancerTache, activerSessionLinkedIn, apercuAjoutManuel, ajouterManuellement, importerCsv, inscrireAvecGarde } from '@jay-reach/core';
