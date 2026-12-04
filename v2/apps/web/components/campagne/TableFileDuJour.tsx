import { Fragment } from 'react';
import Link from 'next/link';
import type { EnvoiPrevu, EtatEnvoi } from '@jay-reach/core';
import { etatAffichage } from '../../lib/file-du-jour';
import { natureDesCanaux, type NatureCanaux } from '../../lib/canaux-sequence';
import { Avatar, Puce } from '../ui';
import type { PuceTon } from '../ui';
import { BoutonChercherEmail } from './BoutonChercherEmail';
import { BoutonEcarterContact } from './BoutonEcarterContact';
import { BoutonReessayer } from './BoutonReessayer';
import { BoutonReporterEnvoi } from './BoutonReporterEnvoi';
import { NomVersLinkedin } from './NomVersLinkedin';

/** Ligne affichée par `TableFileDuJour` : `EnvoiPrevu` + le texte d'étape déjà traduit (l'appelant a accès à `t()`). */
export interface LigneTableFileDuJour extends EnvoiPrevu {
  etapeTexte: string | null;
}

export interface GroupeFileDuJour {
  /** Heure de début de la tranche, deux chiffres (« 09 »). */
  heure: string;
  envois: readonly LigneTableFileDuJour[];
}

/**
 * Regroupe des envois déjà triés par heure croissante en tranches d'une
 * heure (fonction pure — brief : « testez leurs fonctions pures » pour ce
 * qui entoure les composants clients). Un envoi sans heure connue forme sa
 * propre tranche, à sa place dans l'ordre reçu.
 */
export function grouperParHeure(envois: readonly LigneTableFileDuJour[]): GroupeFileDuJour[] {
  const groupes: { heure: string; envois: LigneTableFileDuJour[] }[] = [];
  for (const envoi of envois) {
    const heure = envoi.heure ? envoi.heure.slice(0, 2) : '—';
    const dernier = groupes.at(-1);
    if (dernier && dernier.heure === heure) {
      dernier.envois.push(envoi);
    } else {
      groupes.push({ heure, envois: [envoi] });
    }
  }
  return groupes;
}

/** « 09:00 à 10:00 » à partir de « 09 » — arithmétique pure, pas de traduction (chiffres). */
export function intituleTrancheHoraire(heure: string): string {
  const h = Number(heure);
  if (!Number.isFinite(h)) return '—';
  const fin = (h + 1) % 24;
  const deuxChiffres = (n: number) => String(n).padStart(2, '0');
  return `${deuxChiffres(h)}:00 à ${deuxChiffres(fin)}:00`;
}

export interface TableFileDuJourLibelles {
  colonneHeure: string;
  colonneContact: string;
  colonneEtape: string;
  colonneDepuis: string;
  colonneEtat: string;
  /** Compte d'une tranche (« 4 emails », « 2 actions LinkedIn »), pluriel ICU déjà résolu par l'appelant, selon les canaux de la tranche. */
  groupeCompte: (n: number, nature: NatureCanaux) => string;
  etat: Record<EtatEnvoi, string>;
  livraisonEnAttente: string;
  relire: string;
  /** Puce « Texte modifié » : l'opérateur a retouché le texte de cet envoi. */
  texteModifie: string;
  reporter: string;
  ecarter: string;
  reessayer: string;
  chercherEmail: string;
  coutChercherEmail: string;
  aucunePlaceholder: string;
  /**
   * Le seul motif de blocage traduit, et le seul que l'opérateur puisse lever lui-même.
   *
   * Les autres motifs techniques s'affichent bruts depuis toujours : dette antérieure à ce lot,
   * qu'on ne traite pas au passage pour ne pas la faire passer pour réglée.
   */
  postARelire: string;
  /** L'accroche IA de cette personne n'est pas encore écrite : l'envoi attend, rien à faire. */
  accrocheEnAttente: string;
  /** Aucune accroche n'a pu être écrite : le `missing_variable` vient d'elle, pas d'un prénom manquant. */
  accrocheManquante: string;
  /** Ouvre le tiroir de retouche d'un envoi bloqué faute d'accroche. */
  retoucher: string;
  /** Mène à l'onglet Posts de la campagne, là où la relecture se fait. */
  relirePost: string;
  /** Libellé accessible du lien du nom vers LinkedIn (« Profil LinkedIn de X, nouvel onglet »). */
  lienLinkedin: (nom: string) => string;
}

/**
 * Le motif de blocage que ce tableau sait dire, et vers lequel il sait mener.
 *
 * Écrit UNE fois, lu par la colonne d'état et par celle des actions : les deux doivent parler du
 * même blocage, sinon l'opérateur lit une explication sans geste, ou un geste sans explication.
 */
const MOTIF_POST_A_RELIRE = 'post_a_relire';
/** Écrit par le moteur (`email-salesblink.ts`) tant que l'accroche IA n'est pas écrite. */
const MOTIF_ACCROCHE_EN_ATTENTE = 'accroche_en_attente';

/** Le motif brut traduit quand l'écran sait le dire ; sinon le code, comme avant. */
function motifAffiche(envoi: EnvoiPrevu, libelles: TableFileDuJourLibelles): string {
  const motif = envoi.raisonEchec ?? '';
  if (motif === MOTIF_POST_A_RELIRE) return libelles.postARelire;
  if (motif === MOTIF_ACCROCHE_EN_ATTENTE) return libelles.accrocheEnAttente;
  if (motif === 'missing_variable' && envoi.accrocheManquante) return libelles.accrocheManquante;
  return motif;
}

/** Ton de puce par état — réutilisé par le tiroir « Relire avant envoi » (`TiroirRelecture`, même statut réel). */
export const TON_ETAT: Record<EtatEnvoi, PuceTon> = {
  scheduled: 'gris',
  pending_approval: 'attention',
  approved: 'gris',
  dispatched: 'accent',
  delivered: 'bon',
  failed: 'erreur',
  blocked: 'attention',
  cancelled: 'gris',
  skipped: 'gris',
};

/** États pour lesquels l'envoi n'est pas encore parti — Relire/Reporter/Écarter ont un sens. */
const ETATS_A_VENIR = new Set<EtatEnvoi>(['scheduled', 'pending_approval', 'approved']);

/** Canaux dont l'envoi porte un texte à relire (et à retoucher) : une invitation LinkedIn part sans note. */
const RELISIBLES = new Set<string>(['email', 'linkedin_message']);

/**
 * « Relire » est la seule entrée vers l'approbation (`TiroirRelecture`) : tout envoi `pending_approval` l'offre,
 * quel que soit le canal (invitation, courrier compris). Un envoi à venir hors approbation ne se relit que s'il
 * porte un texte (email, message LinkedIn).
 */
export function afficherRelire(etat: EtatEnvoi, canalReel: string | undefined): boolean {
  if (etat === 'pending_approval') return true;
  return ETATS_A_VENIR.has(etat) && canalReel !== undefined && RELISIBLES.has(canalReel);
}

function LigneEnvoiRendue({
  envoi,
  organisationId,
  campagneId,
  libelles,
  raisonEnrichissementIndisponible,
}: {
  envoi: LigneTableFileDuJour;
  organisationId: string;
  campagneId: string;
  libelles: TableFileDuJourLibelles;
  raisonEnrichissementIndisponible: string | null;
}) {
  // F13 (décision 18/09) : « remis »/« parti » dépendent du canal (`etatAffichage`),
  // jamais du statut brut — une action LinkedIn `dispatched` est un départ réel.
  const etat = etatAffichage(envoi);

  return (
    <tr>
      <td className="jr-secondaire jr-cell-heure">{envoi.heure ?? '—'}</td>
      <td>
        <div className="jr-qui">
          <Avatar nom={envoi.contactNom} canal={envoi.canal} />
          <span>
            <NomVersLinkedin nom={envoi.contactNom} linkedinUrl={envoi.linkedinUrl ?? null} libelleLien={libelles.lienLinkedin(envoi.contactNom)} />
            <small>{envoi.campagneNom ?? ''}</small>
          </span>
        </div>
      </td>
      <td>
        <b className="jr-demi-gras">{envoi.etapeTexte ?? '—'}</b>
        {envoi.objet && <small className="jr-secondaire jr-detail-ligne">{envoi.objet}</small>}
      </td>
      <td>
        <span className="jr-secondaire">{envoi.expediteur ?? '—'}</span>
      </td>
      <td>
        <Puce ton={TON_ETAT[etat]} point>
          {libelles.etat[etat]}
        </Puce>
        {envoi.texteModifie && ETATS_A_VENIR.has(etat) && <Puce ton="accent">{libelles.texteModifie}</Puce>}
        {etat === 'dispatched' && (
          <small className="jr-secondaire jr-detail-ligne avec-marge">{libelles.livraisonEnAttente}</small>
        )}
        {envoi.raisonEchec && (etat === 'failed' || etat === 'blocked') && (
          <small className="jr-secondaire jr-detail-ligne avec-marge">
            {motifAffiche(envoi, libelles)}
          </small>
        )}
      </td>
      <td className="jr-cell-actions">
        {etat === 'blocked' && envoi.raisonEchec === MOTIF_POST_A_RELIRE ? (
          // Le geste à faire, pas seulement le constat : la relecture se fait dans l'onglet
          // Posts de CETTE campagne, dont l'identifiant est déjà une prop — aucune requête de
          // plus par ligne pour construire ce lien.
          <Link href={`/campaigns/${campagneId}/posts`} className="jr-bouton petit">
            {libelles.relirePost}
          </Link>
        ) : etat === 'blocked' && envoi.retouchable ? (
          // Une accroche refusée ou en échec laisse l'envoi bloqué : le geste est d'écrire le message à la main
          // (le tiroir « Relire » sait retoucher un blocage de ce motif, et seulement de celui-ci).
          <Link href={`?relire=${envoi.id}`} className="jr-bouton petit">
            {libelles.retoucher}
          </Link>
        ) : etat === 'blocked' && envoi.raisonEchec === 'not_sendable' && envoi.signalId ? (
          <BoutonChercherEmail
            organisationId={organisationId}
            signalId={envoi.signalId}
            libelle={libelles.chercherEmail}
            cout={libelles.coutChercherEmail}
            raisonIndisponible={raisonEnrichissementIndisponible}
          />
        ) : ETATS_A_VENIR.has(etat) ? (
          <span className="jr-actions-en-ligne">
            {afficherRelire(etat, envoi.canalReel) && (
              <Link href={`?relire=${envoi.id}`} className="jr-bouton petit">
                {libelles.relire}
              </Link>
            )}
            <BoutonReporterEnvoi actionId={envoi.id} campagneId={campagneId} libelle={libelles.reporter} />
            {envoi.contactId && <BoutonEcarterContact contactId={envoi.contactId} campagneId={campagneId} libelle={libelles.ecarter} />}
          </span>
        ) : etat === 'failed' ? (
          <span className="jr-actions-en-ligne">
            <BoutonReessayer actionId={envoi.id} campagneId={campagneId} libelle={libelles.reessayer} />
            {envoi.contactId && <BoutonEcarterContact contactId={envoi.contactId} campagneId={campagneId} libelle={libelles.ecarter} />}
          </span>
        ) : (
          <span className="jr-secondaire">{libelles.aucunePlaceholder}</span>
        )}
      </td>
    </tr>
  );
}

export function TableFileDuJour({
  envois,
  organisationId,
  campagneId,
  libelles,
  raisonEnrichissementIndisponible = null,
}: {
  envois: readonly LigneTableFileDuJour[];
  organisationId: string;
  campagneId: string;
  libelles: TableFileDuJourLibelles;
  /** Voir le commentaire de `TableContactsProps.raisonEnrichissementIndisponible` — même garde-fou, même provenance (chargé une fois par la page). */
  raisonEnrichissementIndisponible?: string | null;
}) {
  const groupes = grouperParHeure(envois);
  return (
    <table className="jr-table">
      <thead>
        <tr>
          <th>{libelles.colonneHeure}</th>
          <th>{libelles.colonneContact}</th>
          <th>{libelles.colonneEtape}</th>
          <th>{libelles.colonneDepuis}</th>
          <th>{libelles.colonneEtat}</th>
          <th />
        </tr>
      </thead>
      <tbody>
        {groupes.map((groupe) => (
          <Fragment key={`groupe-${groupe.heure}`}>
            <tr className="groupe">
              <td colSpan={6}>
                {intituleTrancheHoraire(groupe.heure)} · {libelles.groupeCompte(groupe.envois.length, natureDesCanaux(groupe.envois.map((e) => e.canal)))}
              </td>
            </tr>
            {groupe.envois.map((envoi) => (
              <LigneEnvoiRendue
                key={envoi.id}
                envoi={envoi}
                organisationId={organisationId}
                campagneId={campagneId}
                libelles={libelles}
                raisonEnrichissementIndisponible={raisonEnrichissementIndisponible}
              />
            ))}
          </Fragment>
        ))}
      </tbody>
    </table>
  );
}
