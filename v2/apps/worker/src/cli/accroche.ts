/**
 * Point d'entrée du CLI des accroches : `jay-reach accroche essai --organisation <uuid> [--campagne <uuid>] [--nombre <n>]`.
 *
 * Toute la mécanique vit dans `../handlers/accroche-essai.ts`. Ce fichier ne garde que `main()` et son garde
 * « lancé directement » : ni `index.ts` ni un module qu'il importe ne doivent l'importer, sinon esbuild l'inline
 * dans `dist/index.js` et le garde devient vrai au démarrage du worker.
 */
import { pathToFileURL } from 'node:url';
import { lireContexteEssai, lireInscriptionsPourEssai, lirePremiereEtapeAMessage } from '@jay-reach/core';
import { createPool, createPoolLecture } from '../db.js';
import { dependancesAccrocheReelles } from '../handlers/accroche.js';
import { prendreCreditAnthropic } from '../handlers/fiche-post.js';
import { executerCommande, type DependancesEssai } from '../handlers/accroche-essai.js';

async function main(): Promise<void> {
  const connectionString = process.env.DATABASE_URL;
  if (!connectionString) {
    console.error('DATABASE_URL manquant');
    process.exit(1);
  }
  // Toutes les lectures passent par un pool en lecture seule ; le pool normal ne sert qu'au crédit Anthropic.
  const pool = createPool(connectionString);
  const poolLecture = createPoolLecture(connectionString);
  const d: DependancesEssai = {
    ecrire: (l) => console.log(l),
    lireInscriptions: (org, n, campagneId) => lireInscriptionsPourEssai(poolLecture, org, n, campagneId),
    lirePremiereEtape: (org, campagneId, locale) => lirePremiereEtapeAMessage(poolLecture, org, campagneId, locale),
    lireContexteEssai: (org, id) => lireContexteEssai(poolLecture, org, id),
    base: { ...dependancesAccrocheReelles(poolLecture, process.env.ENCRYPTION_KEY), prendreCredit: (org) => prendreCreditAnthropic(pool, org) },
  };
  let code = 1;
  try {
    code = await executerCommande(process.argv.slice(2), d);
  } finally {
    await Promise.all([pool.end(), poolLecture.end()]);
  }
  process.exit(code);
}

// Lancé directement (pas importé par les tests).
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  void main();
}
