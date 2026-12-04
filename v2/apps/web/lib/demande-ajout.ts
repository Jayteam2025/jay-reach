import { hasMinRole, type MembershipRole } from '@jay-reach/core/roles.js';
import type { PuceTon } from '../components/ui/Puce';

/**
 * Libellés d'une demande d'ajout manuel (bloc « Ajouts en cours » de l'onglet Contacts).
 *
 * Le worker stocke un code dans `ajouts_manuels.motif` ; seuls les codes connus ci-dessous sont traduits. Tout autre
 * texte (message d'une erreur de collecte, ancien libellé français écrit en dur) donne le libellé générique : un
 * texte stocké n'est jamais affiché tel quel, il ne serait pas dans la langue de l'utilisateur.
 */

export type DemandeAffichable = {
  status: 'en_attente' | 'echec' | 'refuse';
  motif: string | null;
  postUrl: string | null;
  /** Faux : le worker ne relit que le post, sans visite de profil (ni session ni budget en jeu). */
  lireProfil: boolean;
};

export type LibelleDemande = { ton: PuceTon; puce: string; motif: string; retirable: boolean };

const MOTIFS_ECHEC = [
  'profil_introuvable',
  'adresse_de_profil_absente',
  'contact_introuvable',
  'liste_introuvable',
  'campagne_introuvable',
  'essais_epuises',
  'enregistrement_refuse',
  'collecte_illisible',
  'prenom_manquant',
  'post_invalide',
] as const;

const MOTIFS_REFUS = ['ne_plus_contacter', 'exclusion', 'deja_inscrit', 'deja_ailleurs', 'contact_introuvable'] as const;

function parmi<T extends string>(liste: readonly T[], valeur: string | null): valeur is T {
  return valeur !== null && (liste as readonly string[]).includes(valeur);
}

/** `t` : traducteur de l'espace `ajoutManuel.enCours`. */
export function libelleDemande(
  d: DemandeAffichable,
  profilsLisibles: number,
  t: (cle: string) => string,
): LibelleDemande {
  if (d.status === 'en_attente') {
    if (!d.lireProfil) {
      return { ton: 'li', puce: t('puces.enAttente'), motif: t('motifs.postSeul'), retirable: false };
    }
    if (d.motif === 'session_absente') {
      return { ton: 'attention', puce: t('puces.enAttente'), motif: t('motifs.session_absente'), retirable: false };
    }
    if (profilsLisibles <= 0) {
      return { ton: 'attention', puce: t('puces.enAttente'), motif: t('motifs.budgetEpuise'), retirable: false };
    }
    return {
      ton: 'li',
      puce: t('puces.aLire'),
      motif: d.postUrl ? t('motifs.aLireAvecPost') : t('motifs.aLire'),
      retirable: false,
    };
  }
  if (d.status === 'echec') {
    if (d.motif === 'profil_introuvable') {
      return { ton: 'erreur', puce: t('puces.profilIntrouvable'), motif: t('motifs.profil_introuvable'), retirable: true };
    }
    return {
      ton: 'erreur',
      puce: t('puces.echec'),
      motif: parmi(MOTIFS_ECHEC, d.motif) ? t(`motifs.${d.motif}`) : t('motifs.autre'),
      retirable: true,
    };
  }
  return {
    ton: 'gris',
    puce: t('puces.refuse'),
    motif: parmi(MOTIFS_REFUS, d.motif) ? t(`motifs.${d.motif}`) : t('motifs.refusAutre'),
    retirable: true,
  };
}

/** Le bouton « Ajouter des personnes » n'est offert qu'à partir du rôle operator ; l'action reste gardée côté serveur. */
export function peutAjouterPersonnes(role: MembershipRole | null): boolean {
  return role !== null && hasMinRole(role, 'operator');
}
