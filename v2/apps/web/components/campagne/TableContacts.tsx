import Link from 'next/link';
import type { CategorieTaille, ContactCampagne, StatutContactCampagne } from '@jay-reach/core';
import { Avatar, Puce, Table } from '../ui';
import type { PuceTon } from '../ui';
import { BoutonChercherEmail } from './BoutonChercherEmail';
import { BoutonEcarterContact } from './BoutonEcarterContact';
import { BoutonReprendre } from './BoutonReprendre';
import { TexteTronque } from '../ui/TexteTronque';
import { NomVersLinkedin } from './NomVersLinkedin';

/**
 * Ligne affichée par `TableContacts` : `ContactCampagne`
 * (`packages/core/src/fonctions/campagnes.ts::listerContactsCampagne`),
 * complétée quand la variante `global` (tâche 18, colonne Campagne) l'exige —
 * pas de champ ajouté à `ContactCampagne` lui-même pour ce seul besoin
 * d'affichage.
 */
export interface LigneTableContacts extends ContactCampagne {
  /** Requis en variante `global` (chaque ligne peut appartenir à une campagne différente) ; sinon `campagneId` de `TableContactsProps` fait foi. */
  campagneId?: string;
  campagneNom?: string;
  /** Texte déjà traduit de l'étape (« Étape 3 »), calculé par l'appelant (accès à `t()`) — `null` si `etape` est `null`. */
  etapeTexte: string | null;
  /**
   * Libellé déjà traduit du motif de pause (`libelleMotifPause`, `lib/motif-pause.ts`),
   * calculé par l'appelant — `null` hors statut `en_pause`.
   */
  motifPauseAffiche: { texte: string; title: string | null } | null;
  /**
   * Libellé déjà traduit de la date du prochain message (`libelleProchainMessage`,
   * `lib/motif-pause.ts`, F11), calculé par l'appelant — `null` hors statut `en_sequence`
   * ou sans échéance connue.
   */
  prochainMessageAffiche: string | null;
}

export interface TableContactsLibelles {
  colonneContact: string;
  colonnePourquoi: string;
  colonneScore: string;
  /** Colonne de la phrase du modèle (`ligne.explication`) ; absente = pas de colonne (écran global). */
  colonneExplication?: string;
  colonneEmail: string;
  colonneEtape: string;
  colonneCampagne: string;
  colonneAction: string;
  emailVerifie: string;
  emailATrouver: string;
  /** Étiquette de la catégorie de taille, qui dit qu'elle est estimée, à côté de l'entreprise. */
  taille: Record<CategorieTaille, string>;
  /** Infobulle de la taille : la tranche d'effectif mesurée (`max` nul = « et plus »). */
  trancheTaille: (min: number, max: number | null) => string;
  sansEtape: string;
  statut: Record<StatutContactCampagne, string>;
  chercherEmail: string;
  coutChercherEmail: string;
  ecarter: string;
  /** Libellé du bouton de reprise d'une inscription en pause (T29) — même libellé quel que soit le motif depuis F11. */
  reprendre: string;
  /** Bouton qui ouvre la fiche (`?contact=<id>`), le nom ouvrant désormais le profil LinkedIn. */
  ouvrirFiche: string;
  /** Libellé accessible du lien du nom vers LinkedIn (« Profil LinkedIn de X, nouvel onglet »). */
  lienLinkedin: (nom: string) => string;
  vide: string;
}

export interface TableContactsProps {
  lignes: readonly LigneTableContacts[];
  colonnes: 'campagne' | 'global';
  organisationId: string;
  /** Campagne courante — sert aux actions d'une ligne qui ne porte pas son propre `campagneId` (variante `campagne`). */
  campagneId?: string;
  libelles: TableContactsLibelles;
  /**
   * Point 2 (issue #120), campagne à LISTE seulement — jamais posé par la page
   * Contacts globale (`colonnes="global"`, qui mélange des natures de
   * campagne différentes). Absent : campagne à sources, colonnes « Pourquoi
   * lui »/« Score » inchangées. `{ trouve: true, titre }` : les deux colonnes
   * sont remplacées par UNE colonne `titre`, valeur `ligne.intitulePosteListe`
   * (`listerContactsCampagne`, `colonnePosteListe`). `{ trouve: false }` : la
   * liste n'a pas cette colonne dans son CSV — les deux colonnes sont
   * simplement masquées, sans remplacement (mise en page fine laissée à une
   * tâche suivante).
   */
  posteListe?: { trouve: boolean; titre: string };
  /**
   * Motif déjà traduit d'indisponibilité du bouton « Chercher l'email » — non `null`/absent
   * quand `enrichissements_par_jour` (réglages de l'organisation) vaut 0 (constat produit,
   * 18/09, tour de correction G4) : état de L'INSTANCE, identique pour toutes les lignes de
   * cette table, donc chargé UNE FOIS par la page appelante (jamais une requête par ligne)
   * et transmis tel quel ici. Absent (page qui n'affiche jamais ce bouton) : traité comme
   * `null`, bouton actif.
   */
  raisonEnrichissementIndisponible?: string | null;
}

/**
 * Statuts pour lesquels la dernière colonne montre une action plutôt qu'une
 * puce d'état : `sans_email` (Chercher l'email) et `a_contacter` (Écarter,
 * seul statut « avant séquence » qui n'a pas encore d'inscription active à
 * arrêter — `ecarterDuneCampagne` marque alors le signal d'origine).
 */
export const TON_STATUT: Record<StatutContactCampagne, PuceTon> = {
  ne_plus_contacter: 'erreur',
  rebond: 'attention',
  interesse: 'bon',
  a_repondu: 'bon',
  ecarte: 'gris',
  en_attente_coordonnee: 'attention',
  termine: 'gris',
  en_pause: 'attention',
  en_sequence: 'accent',
  en_verification: 'attention',
  sans_email: 'attention',
  a_contacter: 'gris',
};

/**
 * Clé stable d'une ligne : ses cellules portent des boutons à état local (erreur, « en cours »)
 * qui ne doivent pas migrer sur la ligne voisine quand la liste se raccourcit. Une même
 * personne peut figurer dans deux campagnes (variante `global`) : la campagne fait partie de la clé.
 */
export function cleLigneContact(ligne: LigneTableContacts, index: number): string {
  const identite = ligne.inscriptionId ?? ligne.contactId ?? ligne.signalId;
  return identite ? `${ligne.campagneId ?? ''}:${identite}` : `sans-id:${index}`;
}

export function TableContacts({
  lignes,
  colonnes,
  organisationId,
  campagneId,
  libelles,
  posteListe,
  raisonEnrichissementIndisponible = null,
}: TableContactsProps) {
  return (
    <Table
      colonnes={[
        // Largeur de contenu cible + plancher garanti (tour de correction F6, point 31) : sur
        // /contacts (colonnes « global », 7 colonnes rivales), Contact se réduisait à 77 px et les
        // noms coupaient lettre à lettre — `largeur: '28%'` n'est qu'une CIBLE (pas de `largeurMax`,
        // contrairement à `pourquoi`/`action` : Contact reste libre de grandir s'il reste de la
        // place, comme sur l'onglet Contacts d'une campagne où il montait à 469 px hier), et
        // `jr-colonne-contact` pose un plancher dur de 200 px en CSS pour le pire des cas.
        { cle: 'contact', titre: libelles.colonneContact, largeur: '28%', classe: 'jr-colonne-contact' },
        ...(colonnes === 'global' ? [{ cle: 'campagne', titre: libelles.colonneCampagne }] : []),
        // Largeurs automatiques (tour de correction F6, points 20 et 31) : « Étape 2 » ne coupe
        // plus sur deux lignes ; Pourquoi lui est la colonne compressible (même mécanisme que
        // Modèle au point 25 bis, `largeurMax: '0'`) — sans lui, un texte long (« AGENT COMMERCIAL
        // TERRAIN & TÉL... ») forçait sa largeur minimale à celle de sa propre phrase, jamais
        // compressible en `table-layout: auto` malgré l'ellipse posée sur le `span.jr-tronque`.
        ...(posteListe
          ? posteListe.trouve
            ? // Même calage que `pourquoi` ci-dessous (point 3, tour de correction F5) : cette
              // colonne affiche un intitulé de poste venu d'un CSV importé, potentiellement long,
              // qui sans `largeurMax` forcerait la largeur minimale de toute la table.
              [{ cle: 'posteListe', titre: posteListe.titre, largeur: '30%', largeurMax: '0' }]
            : []
          : [
              { cle: 'pourquoi', titre: libelles.colonnePourquoi, largeur: '30%', largeurMax: '0' },
              { cle: 'score', titre: libelles.colonneScore },
              ...(libelles.colonneExplication
                ? [{ cle: 'explication', titre: libelles.colonneExplication, largeur: '25%', largeurMax: '0' }]
                : []),
            ]),
        { cle: 'email', titre: libelles.colonneEmail },
        { cle: 'etape', titre: libelles.colonneEtape, nowrap: true },
        { cle: 'action', titre: libelles.colonneAction, nowrap: true, largeur: '1%' },
      ]}
      vide={libelles.vide}
      cles={lignes.map(cleLigneContact)}
      lignes={lignes.map((ligne) => {
        const campagneDeLaLigne = ligne.campagneId ?? campagneId;
        return {
          contact: (
            <div className="jr-qui">
              {ligne.contactId ? (
                <Link href={`?contact=${ligne.contactId}`} aria-label={libelles.ouvrirFiche} tabIndex={-1}>
                  <Avatar nom={ligne.nom} />
                </Link>
              ) : (
                <Avatar nom={ligne.nom} />
              )}
              <span>
                <NomVersLinkedin nom={ligne.nom} linkedinUrl={ligne.linkedinUrl} libelleLien={libelles.lienLinkedin(ligne.nom)} />
                <small>
                  {ligne.poste || ligne.entreprise || ligne.categorieTaille ? (
                    <>
                      {[ligne.poste, ligne.entreprise].filter(Boolean).join(' · ')}
                      {ligne.categorieTaille && (
                        <>
                          {ligne.poste || ligne.entreprise ? ' · ' : ''}
                          <span title={ligne.trancheTaille ? libelles.trancheTaille(ligne.trancheTaille.min, ligne.trancheTaille.max) : undefined}>
                            {libelles.taille[ligne.categorieTaille]}
                          </span>
                        </>
                      )}
                    </>
                  ) : (
                    '—'
                  )}
                </small>
              </span>
            </div>
          ),
          ...(colonnes === 'global' ? { campagne: ligne.campagneNom ?? '—' } : {}),
          ...(posteListe
            ? posteListe.trouve
              ? {
                  // Pas `jr-petit` (contrairement à `pourquoi`) : l'intitulé de poste est une
                  // donnée principale de la ligne, pas une justification, il garde sa taille normale.
                  posteListe: ligne.intitulePosteListe ? (
                    <TexteTronque>{ligne.intitulePosteListe}</TexteTronque>
                  ) : (
                    <span className="jr-secondaire">—</span>
                  ),
                }
              : {}
            : {
                pourquoi: ligne.pourquoi ? (
                  <TexteTronque className="jr-petit">{ligne.pourquoi}</TexteTronque>
                ) : (
                  <span className="jr-secondaire">—</span>
                ),
                score: ligne.score ?? <span className="jr-secondaire">—</span>,
                ...(libelles.colonneExplication
                  ? {
                      explication: ligne.explication ? (
                        <TexteTronque className="jr-petit">{ligne.explication}</TexteTronque>
                      ) : (
                        <span className="jr-secondaire">—</span>
                      ),
                    }
                  : {}),
              }),
          email: ligne.email ? (
            <Puce ton="bon" point>
              {libelles.emailVerifie}
            </Puce>
          ) : (
            <Puce ton="attention" point>
              {libelles.emailATrouver}
            </Puce>
          ),
          etape: ligne.etapeTexte ?? <span className="jr-secondaire">{libelles.sansEtape}</span>,
          action: (
            <span className="jr-actions-en-ligne">
              {ligne.contactId && (
                <Link href={`?contact=${ligne.contactId}`} className="jr-bouton petit">
                  {libelles.ouvrirFiche}
                </Link>
              )}
              {ligne.statut === 'sans_email' && ligne.signalId ? (
                // Un contact sans email ET sans signal (R36, inscription manuelle sans email
                // renseigné) retombe sur la puce générique ci-dessous : rien à enrichir sans
                // signal (pas de compte à résoudre), `enrichirMaintenant` exige un `signalId`.
                <BoutonChercherEmail
                  organisationId={organisationId}
                  signalId={ligne.signalId}
                  libelle={libelles.chercherEmail}
                  cout={libelles.coutChercherEmail}
                  raisonIndisponible={raisonEnrichissementIndisponible}
                />
              ) : ligne.statut === 'a_contacter' ? (
                ligne.contactId && campagneDeLaLigne ? (
                  <BoutonEcarterContact contactId={ligne.contactId} campagneId={campagneDeLaLigne} libelle={libelles.ecarter} />
                ) : (
                  <Puce ton={TON_STATUT.a_contacter} point>
                    {libelles.statut.a_contacter}
                  </Puce>
                )
              ) : ligne.statut === 'en_pause' ? (
                // Empilé plutôt que côte à côte (tour de correction F6, point 20) : un motif de
                // pause à côté du bouton Reprendre additionnait leurs deux largeurs et poussait la
                // colonne Statut/Action bien au-delà de son contenu réel. Le motif s'écrit en entier
                // sur une ou deux lignes (`jr-motif-pause`, `max-width` sans troncature, point 20 ter
                // — la première version tronquait à l'ellipse, coupant l'information utile : « Absent,
                // reprise le 24 s… » alors que la date EST le message). `title` repris tel quel avant
                // ce correctif (`libelleMotifPause` : code brut du motif, seulement pour le repli
                // générique non reconnu — jamais pour un motif su, jamais un doublon du texte visible).
                <div className="jr-action-empilee">
                  <Puce ton={TON_STATUT.en_pause} point>
                    {libelles.statut.en_pause}
                  </Puce>
                  {ligne.motifPauseAffiche && (
                    <div className="jr-petit jr-motif-pause" title={ligne.motifPauseAffiche.title ?? undefined}>
                      {ligne.motifPauseAffiche.texte}
                    </div>
                  )}
                  {ligne.inscriptionId && campagneDeLaLigne && (
                    <BoutonReprendre inscriptionId={ligne.inscriptionId} campagneId={campagneDeLaLigne} libelle={libelles.reprendre} />
                  )}
                </div>
              ) : ligne.statut === 'en_sequence' && ligne.prochainMessageAffiche ? (
                // Même empilement que la ligne « en pause » ci-dessus (F11) : la date du
                // prochain message est bornée par `jr-prochain-message` (`max-width: 220px`,
                // `composants.css`), donc portée par cette colonne existante sans l'élargir.
                <div className="jr-action-empilee">
                  <Puce ton={TON_STATUT.en_sequence} point>
                    {libelles.statut.en_sequence}
                  </Puce>
                  <div className="jr-petit jr-prochain-message">{ligne.prochainMessageAffiche}</div>
                </div>
              ) : (
                <Puce ton={TON_STATUT[ligne.statut]} point>
                  {libelles.statut[ligne.statut]}
                </Puce>
              )}
            </span>
          ),
        };
      })}
    />
  );
}
