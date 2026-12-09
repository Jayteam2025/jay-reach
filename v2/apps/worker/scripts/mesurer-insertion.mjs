/** Mesure le cout d'une insertion de signal, telle que insertSignals la fait. */
import { Pool } from 'pg';

// Variables requises : DATABASE_URL, ORGANISATION_ID (uuid de l'organisation).
const ORG = process.env.ORGANISATION_ID;
if (!ORG) {
  console.error("ORGANISATION_ID absent : identifiant (uuid) de l'organisation a mesurer.");
  process.exit(1);
}

const pool = new Pool({ connectionString: process.env.DATABASE_URL });
const N = Number(process.argv[2] ?? 20);
const t0 = Date.now();
for (let i = 0; i < N; i++) {
  await pool.query(
    `select 1 from signals
      where organization_id = $1 and fingerprint = $2
        and occurred_at > now() - interval '30 days' limit 1`,
    [ORG, `mesure-${i}`],
  );
}
const dt = Date.now() - t0;
console.log(`${N} requetes en ${dt} ms  ->  ${(dt / N).toFixed(1)} ms par requete`);
console.log(`extrapolation pour 978 signaux : ${((dt / N) * 978 / 1000).toFixed(1)} s`);
await pool.end();
