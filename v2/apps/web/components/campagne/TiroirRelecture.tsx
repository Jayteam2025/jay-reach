'use client';

import { useState, useTransition } from 'react';
import { useRouter } from 'next/navigation';
import { useTranslations } from 'next-intl';
import type { ApercuEnvoi } from '@jay-reach/core';
import { Tiroir, Message, Puce } from '../ui';
import type { PuceTon } from '../ui';
import { setActionApproval } from '../../app/actions/approvals';
import { actionEcarterDuneCampagne, actionRetoucherEnvoi } from '../../app/actions/file-du-jour';

export interface TiroirRelectureLibelles {
  titre: string;
  fermer: string;
  /** Libellé du bloc « Email tel qu'il partira » (D3) — pas le sous-titre du tiroir, remplacé par `sousTitre`. */
  emailTitre: string;
  /** Heure prévue déjà formatée (fuseau de l'organisation, même convention que `EnvoiPrevu.heure` d'`aujourdhui.ts`) — `null` si jamais programmé. */
  heureLibelle: string | null;
  /** Statut réel de l'action (`campagne.queue.status.*`, sans compteur — D1, tour de correction 1). */
  statut: string;
  /** Ton de la puce de statut — même correspondance que la puce d'état de `TableFileDuJour` (`TON_ETAT`). */
  statutTon: PuceTon;
  /** « Score {n} », `null` sans score (D1). */
  score: string | null;
  /** Sous-titre « {nom} · {poste} · {entreprise} · prévu {HH:MM} depuis {expéditeur} », segments absents déjà omis par l'appelant. */
  sousTitre: string;
  /** Bloc « Pourquoi ce contact » (D2) — `null` masque tout le bloc (aucun signal d'origine, R36). */
  pourquoi: { titre: string; detail: string } | null;
  pourquoiTitre: string;
  /** Sur-titre du message (D3) : « étape {n} · {nom de l'étape} ». */
  etape: string;
  /** Avertissement des variables manquantes (C5, D4) — `null` si aucune. */
  avertissementVariables: string | null;
  aide: string;
  ecarter: string;
  modifierLeTexte: string;
  envoyerTelQuel: string;
  /** « Cet envoi est {statut} : plus rien à relire. » — `null` tant que l'envoi est encore à relire (R39, D6). */
  dejaTraite: string | null;
  /** « Modifié pour {prénom} seulement » (édition). */
  modifiePour: string;
  /** Mention d'origine déjà résolue dans la langue du CONTACT (c'est le texte qui sera ajouté à l'email) ; `null` sans mention. */
  mentionOrigine: string | null;
  /** Longueur maximale du texte pour ce canal ; `null` quand l'envoi n'est pas retouchable. */
  longueurMax: number | null;
  libelleTexte: string;
  annuler: string;
  enregistrer: string;
  enregistrerEtEnvoyer: string;
  revenirAuModele: string;
  texteEnregistre: string;
  /** Puce « Texte modifié ». */
  texteModifie: string;
  /**
   * Envoi bloqué faute d'accroche IA : la retouche est le seul geste (elle le passe en attente d'accord), il n'y a
   * rien à « envoyer tel quel ». Le pied offre « Enregistrer et envoyer » comme pour un accord à donner.
   */
  blocageAccroche: boolean;
}

export interface TiroirRelectureProps {
  actionId: string;
  contactId: string | null;
  campagneId: string;
  organisationId: string;
  apercu: ApercuEnvoi | null;
  libelles: TiroirRelectureLibelles;
  /** Ouvre directement en édition (amorce de test ; l'écran réel part toujours en lecture). */
  editionInitiale?: boolean;
}

/**
 * Pied du tiroir (R39) : les actions tant que l'envoi est encore à relire
 * (`scheduled`/`pending_approval`/`approved`), sinon une ligne discrète, jamais les
 * deux. Lecture : Écarter, plus Envoyer tel quel s'il reste un accord à donner ;
 * édition : Annuler, Enregistrer, plus Enregistrer et envoyer dans le même cas. Composant à part, sans `useRouter` : c'est lui que le brief
 * demande de tester par rendu (D6), la coquille `TiroirRelecture` restant
 * hors du périmètre testable pour la même raison que `BoutonLancerPause`.
 */
export function PiedTiroirRelecture({
  dejaTraite,
  pending,
  peutEcarter,
  aApprouver,
  peutRetoucherEtApprouver = aApprouver,
  enEdition,
  libelles,
  onEcarter,
  onEnvoyerTelQuel,
  onAnnuler,
  onEnregistrer,
  onEnregistrerEtEnvoyer,
}: {
  dejaTraite: string | null;
  pending: boolean;
  peutEcarter: boolean;
  /** `pending_approval` : un accord est à donner (« Envoyer tel quel », « Enregistrer et envoyer »). */
  aApprouver: boolean;
  /** « Enregistrer et envoyer » en édition : `aApprouver`, ou un envoi bloqué faute d'accroche que la retouche débloque. */
  peutRetoucherEtApprouver?: boolean;
  enEdition: boolean;
  libelles: Pick<TiroirRelectureLibelles, 'ecarter' | 'envoyerTelQuel' | 'annuler' | 'enregistrer' | 'enregistrerEtEnvoyer'>;
  onEcarter: () => void;
  onEnvoyerTelQuel: () => void;
  onAnnuler: () => void;
  onEnregistrer: () => void;
  onEnregistrerEtEnvoyer: () => void;
}) {
  if (dejaTraite) {
    return <p className="jr-secondaire">{dejaTraite}</p>;
  }
  if (enEdition) {
    return (
      <>
        <button type="button" className="jr-bouton discret" disabled={pending} onClick={onAnnuler}>
          {libelles.annuler}
        </button>
        <div className="jr-actions">
          <button type="button" className="jr-bouton" disabled={pending} onClick={onEnregistrer}>
            {libelles.enregistrer}
          </button>
          {peutRetoucherEtApprouver && (
            <button type="button" className="jr-bouton principal" disabled={pending} onClick={onEnregistrerEtEnvoyer}>
              {libelles.enregistrerEtEnvoyer}
            </button>
          )}
        </div>
      </>
    );
  }
  return (
    <>
      <button type="button" className="jr-bouton" disabled={pending || !peutEcarter} onClick={onEcarter}>
        {libelles.ecarter}
      </button>
      {aApprouver && (
        <button type="button" className="jr-bouton principal" disabled={pending} onClick={onEnvoyerTelQuel}>
          {libelles.envoyerTelQuel}
        </button>
      )}
    </>
  );
}

/**
 * Tiroir « Relire avant envoi » (`?relire=<actionId>`), ouvert depuis la file
 * du jour. `apercu` et tous les textes composés (`libelles`) sont déjà résolus
 * côté serveur par la page (`apercuEnvoi` + `getTranslations`) : ce composant
 * client ne fait qu'afficher et brancher les actions. `useRouter` ici
 * (fermeture ; la Server Action revalide déjà la page) : ce composant n'entre pas dans le
 * périmètre du test de rendu demandé par le brief (contrairement à
 * `TableContacts`/`PiedTiroirRelecture`), même contrainte que `BoutonLancerPause`.
 */
export function TiroirRelecture({
  actionId,
  contactId,
  campagneId,
  organisationId,
  apercu,
  libelles,
  editionInitiale = false,
}: TiroirRelectureProps) {
  const router = useRouter();
  const t = useTranslations('campagne.file.drawer');
  const [pending, startTransition] = useTransition();
  const [erreur, setErreur] = useState<string | null>(null);
  const [enEdition, setEnEdition] = useState(editionInitiale && apercu !== null);
  const [brouillon, setBrouillon] = useState(apercu?.corps ?? '');
  const [enregistre, setEnregistre] = useState(false);
  // La version revient de l'écriture ; `apercu.version` ne rattrape qu'après la revalidation de la page.
  const [versionEcrite, setVersionEcrite] = useState(0);
  const version = Math.max(apercu?.version ?? 0, versionEcrite);
  const aApprouver = apercu?.statut === 'pending_approval';
  const peutRetoucherEtApprouver = aApprouver || libelles.blocageAccroche;

  function fermer() {
    router.push(`?`, { scroll: false });
  }

  function ecarter() {
    if (!contactId) return;
    setErreur(null);
    startTransition(async () => {
      const res = await actionEcarterDuneCampagne(contactId, campagneId);
      if (res.ok) {
        fermer();
      } else {
        setErreur(res.error);
      }
    });
  }

  function envoyerTelQuel() {
    setErreur(null);
    startTransition(async () => {
      const res = await setActionApproval(organisationId, actionId, 'approve');
      if (res.ok) {
        fermer();
      } else {
        setErreur(res.error);
      }
    });
  }

  function ouvrirEdition() {
    setErreur(null);
    setEnregistre(false);
    setBrouillon(apercu?.corps ?? '');
    setEnEdition(true);
  }

  function annuler() {
    setErreur(null);
    setEnEdition(false);
  }

  function retoucher(texte: string | null, approuver: boolean) {
    setErreur(null);
    startTransition(async () => {
      const res = await actionRetoucherEnvoi(actionId, campagneId, texte, version, approuver);
      if (!res.ok) {
        setErreur(res.error);
        return;
      }
      setVersionEcrite(res.version);
      if (approuver) {
        fermer();
        return;
      }
      setEnEdition(false);
      setEnregistre(texte !== null);
    });
  }

  return (
    <Tiroir
      ouvert
      onFermer={fermer}
      libelleFermer={libelles.fermer}
      titre={libelles.titre}
      description={libelles.sousTitre}
      puces={
        <>
          <Puce ton={libelles.statutTon} point>
            {libelles.statut}
          </Puce>
          {apercu?.texteModifie && <Puce ton="accent">{libelles.texteModifie}</Puce>}
          {libelles.score && <Puce>{libelles.score}</Puce>}
        </>
      }
      pied={
        <PiedTiroirRelecture
          dejaTraite={libelles.dejaTraite}
          pending={pending}
          peutEcarter={contactId !== null}
          aApprouver={aApprouver}
          peutRetoucherEtApprouver={peutRetoucherEtApprouver}
          enEdition={enEdition}
          libelles={libelles}
          onEcarter={ecarter}
          onEnvoyerTelQuel={envoyerTelQuel}
          onAnnuler={annuler}
          onEnregistrer={() => retoucher(brouillon, false)}
          onEnregistrerEtEnvoyer={() => retoucher(brouillon, true)}
        />
      }
    >
      {libelles.pourquoi && (
        <>
          <h4>{libelles.pourquoiTitre}</h4>
          <p>
            <b>{libelles.pourquoi.titre}</b>
            <br />
            <span className="jr-secondaire">{libelles.pourquoi.detail}</span>
          </p>
        </>
      )}
      <h4>
        {libelles.emailTitre} <span>{libelles.etape}</span>
      </h4>
      {apercu && enEdition && (
        <>
          <div className="jr-edition">
            <div className="entete">
              <span>
                <b>{apercu.expediteur ?? '—'}</b>
              </span>
              <span>{libelles.heureLibelle ?? '—'}</span>
            </div>
            <textarea
              aria-label={libelles.libelleTexte}
              value={brouillon}
              maxLength={libelles.longueurMax ?? undefined}
              onChange={(e) => setBrouillon(e.target.value)}
            />
            <div className="compte">
              <span>{libelles.modifiePour}</span>
              <span>{t('charCount', { n: brouillon.length })}</span>
            </div>
          </div>
          {libelles.mentionOrigine && <p className="jr-aide">{libelles.mentionOrigine}</p>}
        </>
      )}
      {apercu && !enEdition && (
        <>
          <Message
            direction="sortant"
            auteur={apercu.expediteur ?? '—'}
            date={libelles.heureLibelle ?? '—'}
            // L'adresse et l'objet n'existent que pour un email : une invitation LinkedIn n'a ni l'un ni l'autre.
            destinataire={apercu.canal === 'email' ? (apercu.destinataire ?? undefined) : undefined}
            avertissement={
              libelles.avertissementVariables ? (
                <div className="jr-bandeau attention">{libelles.avertissementVariables}</div>
              ) : undefined
            }
            objet={apercu.canal === 'email' ? apercu.objet : undefined}
            corps={apercu.corps}
          />
          {apercu.retouchable && libelles.dejaTraite === null && (
            <div className="jr-actions-fin">
              {apercu.texteModifie && (
                <button type="button" className="jr-bouton petit discret" disabled={pending} onClick={() => retoucher(null, false)}>
                  {libelles.revenirAuModele}
                </button>
              )}
              <button type="button" className="jr-bouton petit" disabled={pending} onClick={ouvrirEdition}>
                {libelles.modifierLeTexte}
              </button>
            </div>
          )}
        </>
      )}
      {enregistre && !enEdition && (
        <p className="jr-aide jr-aide-bon" role="status">
          {libelles.texteEnregistre}
        </p>
      )}
      <p className="jr-aide">{libelles.aide}</p>
      {erreur && (
        <div className="jr-notification erreur" role="alert">
          {erreur}
        </div>
      )}
    </Tiroir>
  );
}
