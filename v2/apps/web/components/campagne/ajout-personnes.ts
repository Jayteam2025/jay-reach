/**
 * Ajout manuel de personnes (carte 500) : fonctions pures du tiroir, sans React, testées à part.
 *
 * Le contrôle d'adresse est volontairement léger : il signale une faute de saisie avant tout aller-retour. Le serveur
 * reste seul juge (`apercuAjoutManuel` classe `url_invalide` avec `normaliserUrlProfil`), ce module ne refuse rien.
 */
import type { ParsedRows } from '@jay-reach/core/import/parse.js';
import type { ColumnMapping } from '@jay-reach/core/import/mapping.js';
// Par son chemin de module, jamais le baril (test bundle-client-leger) : ce fichier-là n'importe que des types.
import { urlDePostLinkedin } from '@jay-reach/core/fonctions/ajout-manuel-demande.js';

/** Même forme que `LeadManuel` du cœur (non importé ici : le module du cœur tire la base de données). */
export type LeadSaisi = {
  linkedinUrl?: string;
  postUrl?: string;
  email?: string;
  prenom?: string;
  nom?: string;
  entreprise?: string;
  titre?: string;
};

export type LigneProfil = { profil: string; post: string };

/** Plafond du tiroir, aligné sur `schemaApercuAjout` (au plus 200 leads par appel). */
export const MAX_LIGNES_TIROIR = 200;

const PROFIL = /(?:^|[/.])linkedin\.com\/in\/[^/?#\s]+/i;
const ENTREPRISE = /(?:^|[/.])linkedin\.com\/(?:company|school|showcase)\//i;

/** null = rien à signaler (vide ou forme de profil) ; sinon la nature de la faute, pour choisir le libellé. */
export function fauteProfil(valeur: string): 'entreprise' | 'pas_un_profil' | null {
  const v = valeur.trim();
  if (v === '') return null;
  if (PROFIL.test(v)) return null;
  return ENTREPRISE.test(v) ? 'entreprise' : 'pas_un_profil';
}

/**
 * Un collage de plusieurs lignes éclate en lignes : une par personne. Sur une ligne, le premier lien de post trouvé
 * va dans la colonne du post, le reste forme le profil (séparateurs : tabulation, point-virgule, virgule, espaces).
 */
export function eclaterCollage(texte: string): LigneProfil[] {
  return texte
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l !== '')
    .map((ligne) => {
      const morceaux = ligne.split(/[\t;,]+|\s+/).filter((m) => m !== '');
      const post = morceaux.find((m) => urlDePostLinkedin(m) !== null) ?? '';
      const profil = morceaux.find((m) => m !== post && PROFIL.test(m)) ?? morceaux.find((m) => m !== post) ?? '';
      return { profil, post };
    });
}

/** Les lignes remplies deviennent des leads ; une ligne sans profil est ignorée (même avec un post seul). */
export function leadsDesProfils(lignes: LigneProfil[]): LeadSaisi[] {
  return lignes
    .filter((l) => l.profil.trim() !== '')
    .map((l) => {
      const lead: LeadSaisi = { linkedinUrl: l.profil.trim() };
      if (l.post.trim() !== '') lead.postUrl = l.post.trim();
      return lead;
    });
}

/** Champs du fichier que le tiroir sait porter : les autres colonnes sont ignorées. */
export const CHAMPS_CSV_TIROIR = ['first_name', 'last_name', 'email', 'job_title', 'company', 'linkedin_url', 'post_url'] as const;
export type ChampCsvTiroir = (typeof CHAMPS_CSV_TIROIR)[number];

const VERS_LEAD: Record<ChampCsvTiroir, keyof LeadSaisi> = {
  first_name: 'prenom',
  last_name: 'nom',
  email: 'email',
  job_title: 'titre',
  company: 'entreprise',
  linkedin_url: 'linkedinUrl',
  post_url: 'postUrl',
};

/** Le mappage suggéré, restreint aux champs du tiroir. */
export function mappageTiroir(mapping: ColumnMapping): Partial<Record<string, ChampCsvTiroir>> {
  const garde: Partial<Record<string, ChampCsvTiroir>> = {};
  for (const [colonne, champ] of Object.entries(mapping)) {
    if ((CHAMPS_CSV_TIROIR as readonly string[]).includes(champ)) garde[colonne] = champ as ChampCsvTiroir;
  }
  return garde;
}

/** Une ligne du fichier devient un lead si elle porte un email ou un profil ; les autres sont comptées à part. */
export function leadsDuCsv(
  parsed: ParsedRows,
  mapping: Partial<Record<string, ChampCsvTiroir>>,
): { leads: LeadSaisi[]; sansIdentite: number } {
  const leads: LeadSaisi[] = [];
  let sansIdentite = 0;
  for (const ligne of parsed.rows) {
    const lead: LeadSaisi = {};
    for (const [colonne, champ] of Object.entries(mapping)) {
      if (!champ) continue;
      const valeur = (ligne[colonne] ?? '').trim();
      if (valeur !== '' && lead[VERS_LEAD[champ]] === undefined) lead[VERS_LEAD[champ]] = valeur;
    }
    if (lead.email || lead.linkedinUrl) leads.push(lead);
    else sansIdentite += 1;
  }
  return { leads, sansIdentite };
}

/** Une adresse de profil plus lisible dans une liste : sans protocole ni « www. », sans barre finale. */
export function adresseCourte(url: string): string {
  return url.replace(/^https?:\/\//i, '').replace(/^www\./i, '').replace(/\/+$/, '');
}
