import { z } from 'zod';
import type { SortieAccroche } from './types.js';

const angleSchema = z.enum(['post_reagi', 'titre', 'nomination', 'offre_emploi', 'entreprise', 'autre']);
const accrocheSchema = z.object({
  angle: angleSchema,
  phrase: z.string().min(1),
  faits: z.array(z.object({ champ: z.string(), valeur: z.string() })),
});
const refusSchema = z.object({ refus: z.string().min(1) });

function sansClotures(texte: string): string {
  const m = /```[a-zA-Z]*\s*([\s\S]*?)```/.exec(texte);
  return (m?.[1] ?? texte).trim();
}

/** `erreur` est renvoyée telle quelle au modèle à la nouvelle tentative. */
export function analyserSortie(
  texte: string,
): { ok: true; valeur: SortieAccroche } | { ok: false; erreur: string } {
  let json: unknown;
  try {
    json = JSON.parse(sansClotures(texte));
  } catch {
    return { ok: false, erreur: 'La réponse n\'est pas un JSON valide. Réponds uniquement par un objet JSON.' };
  }
  const estRefus = typeof json === 'object' && json !== null && 'refus' in json;
  const r = estRefus ? refusSchema.safeParse(json) : accrocheSchema.safeParse(json);
  if (!r.success) {
    const detail = r.error.issues.map((i) => `${i.path.join('.') || 'racine'} : ${i.message}`).join(' ; ');
    return { ok: false, erreur: `JSON non conforme : ${detail}` };
  }
  return { ok: true, valeur: r.data };
}
