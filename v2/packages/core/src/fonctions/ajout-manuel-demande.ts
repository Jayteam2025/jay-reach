/**
 * La demande d'ajout : une ligne `ajouts_manuels` en attente, que le worker traitera (lecture du profil et/ou du post
 * LinkedIn, puis inscription gardee). Vit a part de `ajout-manuel.ts` pour que `importerCsv` (sources.ts) puisse la
 * creer sans cycle d'imports.
 *
 * Une demande en attente par (campagne, adresse de profil) : l'index partiel `ajouts_manuels_attente_idx` ;
 * redemander la meme adresse ne leve pas d'erreur, la demande existante reste seule.
 */
import type { Executeur } from '../executeur.js';

export interface ParametresDemande {
  organisationId: string;
  campagneId: string;
  contactId: string | null;
  /** null = la liste manuelle de la campagne ; une ligne de CSV garde la liste de son fichier. */
  listId: string | null;
  /** Adresse de profil en casse conservee (`normaliserUrlProfil`), null pour un lead sans adresse. */
  linkedinUrl: string | null;
  postUrl: string | null;
  lireProfil: boolean;
  creePar: string | null;
}

export async function creerDemandeAjout(ex: Executeur, p: ParametresDemande): Promise<'creee' | 'deja_en_attente'> {
  const res = await ex.query<{ id: string }>(
    `insert into ajouts_manuels (organization_id, campaign_id, contact_id, list_id, linkedin_url, post_url, lire_profil, created_by) /* jr:ajout_demande */
     values ($1, $2, $3, $4, $5, $6, $7, $8)
     on conflict (campaign_id, linkedin_url) where status = 'en_attente' do nothing
     returning id`,
    [p.organisationId, p.campagneId, p.contactId, p.listId, p.linkedinUrl, p.postUrl, p.lireProfil, p.creePar],
  );
  return res.rows[0] ? 'creee' : 'deja_en_attente';
}

/**
 * Une adresse de post ou d'activite LinkedIn (`/posts/…`, `/feed/update/…`), rendue sans parametres ; null sinon.
 * Sert a decider si la valeur d'une colonne de fichier est un post : une colonne « Post » qui porte un intitule
 * de poste n'en est pas un.
 */
export function urlDePostLinkedin(valeur: string): string | null {
  const brut = valeur.trim();
  try {
    const u = new URL(brut.includes('://') ? brut : `https://${brut}`);
    const hote = u.hostname.toLowerCase();
    if (hote !== 'linkedin.com' && !hote.endsWith('.linkedin.com')) return null;
    if (!/^\/(posts|feed\/update|embed\/feed\/update)\/[^/]+/.test(u.pathname)) return null;
    return `https://www.linkedin.com${u.pathname.replace(/\/+$/, '')}`;
  } catch {
    return null;
  }
}
