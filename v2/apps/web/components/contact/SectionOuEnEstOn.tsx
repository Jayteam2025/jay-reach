'use client';

import { useLocale, useTranslations } from 'next-intl';
import type { FicheSequence } from '@jay-reach/core';
import { libelleMotifPause, libelleProchainMessage } from '../../lib/motif-pause';
import { BoutonReprendre } from '../campagne/BoutonReprendre';

export interface SectionOuEnEstOnProps {
  sequence: FicheSequence | null;
  /**
   * Requis pour proposer « Reprendre » sur une pause (T29, R93) — `null` hors
   * d'une campagne (fiche globale, `apps/web/app/(app)/contacts/page.tsx`,
   * qui appelle `lireFiche` sans `campagneId` : `sequence.pause` y est alors
   * toujours nul, donc le bouton ne s'affiche jamais dans ce cas).
   */
  campagneId: string | null;
  /** Fuseau de l'organisation (F11) — formate la date du prochain message, jamais `Europe/Paris` en dur. */
  fuseau: string;
  /** `contacts.email_status` : précise le motif de pause `email_gate:email_non_verifie`. */
  emailStatut?: string | null;
  /** Le balayage Reoon va réellement vérifier l'adresse (`sqlAdresseEnVerification`). */
  verificationEnCours?: boolean;
}

/** `.jr-sequence-pilules .pilule[.faite|.en-cours]` — pas de puce dédiée pour « à venir » (classe nue), même kit que `CarteEtape` (tâche 12). */
function classePilule(etat: FicheSequence['etapes'][number]['etat']): string {
  if (etat === 'faite') return 'pilule faite';
  if (etat === 'en_cours') return 'pilule en-cours';
  return 'pilule';
}

export function SectionOuEnEstOn({ sequence, campagneId, fuseau, emailStatut, verificationEnCours }: SectionOuEnEstOnProps) {
  const t = useTranslations('campagne.fiche');
  const tPause = useTranslations('motifsPause');
  const tActions = useTranslations('campagne.contacts.actions');
  const locale = useLocale();

  // #183 : `lireFiche` garantit `prochainMessageLe` nul quand ce champ est posé — c'est lui qui dit
  // pourquoi rien n'est prévu. La date est `limiteLe`, celle que le moteur appliquera pour le saut.
  const attente = sequence && !sequence.pause ? sequence.attenteAcceptation : null;
  const attenteAffichee = attente
    ? t('sequence.awaitingAcceptance', {
        date: new Intl.DateTimeFormat(locale, { day: 'numeric', month: 'long', timeZone: fuseau }).format(new Date(attente.limiteLe)),
      })
    : null;

  const motifAffiche = sequence?.pause
    ? libelleMotifPause(sequence.pause.motif, sequence.pause.repriseLe, (cle, valeurs) => tPause(cle, valeurs), fuseau, 'fr-FR', emailStatut, verificationEnCours)
    : null;

  // `!sequence.pause` (pas seulement `prochainMessageLe` non nul, déjà garanti par `lireFiche`
  // — `FicheSequence.prochainMessageLe`) : la ligne de pause ci-dessous porte déjà l'échéance
  // de reprise, jamais les deux lignes en même temps.
  const prochainMessageAffiche =
    sequence && !sequence.pause
      ? libelleProchainMessage(sequence.prochainMessageLe, (cle, valeurs) => t(`sequence.${cle}`, valeurs), fuseau)
      : null;

  return (
    <>
      <h4>{t('sections.whereAreWe')}</h4>
      {sequence ? (
        <>
          <div className="jr-sequence-pilules">
            {sequence.etapes.map((e) => (
              <span key={e.position} className={classePilule(e.etat)}>
                {t('sequence.step', { n: e.position })}
              </span>
            ))}
          </div>
          {sequence.boite && (
            <p className="jr-secondaire" style={{ margin: '8px 0 0', fontSize: 13.5 }}>
              {t('sequence.sentBy', { boite: sequence.boite.identite })}
            </p>
          )}
          {sequence.pause && motifAffiche && campagneId && (
            <p className="jr-secondaire" style={{ margin: '8px 0 0', fontSize: 13.5 }}>
              {t('sequence.pausedLine', { motif: motifAffiche.texte })}{' '}
              <BoutonReprendre inscriptionId={sequence.pause.inscriptionId} campagneId={campagneId} libelle={tActions('resume')} />
            </p>
          )}
          {!sequence.pause && prochainMessageAffiche && (
            <p className="jr-secondaire" style={{ margin: '8px 0 0', fontSize: 13.5 }}>
              {prochainMessageAffiche}
            </p>
          )}
          {attenteAffichee && (
            <p className="jr-secondaire" style={{ margin: '8px 0 0', fontSize: 13.5 }}>
              {attenteAffichee}
            </p>
          )}
        </>
      ) : (
        <p className="jr-secondaire">{t('sequence.empty')}</p>
      )}
    </>
  );
}
