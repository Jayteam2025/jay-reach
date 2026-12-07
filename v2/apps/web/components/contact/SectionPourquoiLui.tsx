'use client';

import { useTranslations } from 'next-intl';
import type { FicheAccroche, FichePourquoi, FicheScore } from '@jay-reach/core';
import { TuileLogo, type TuileLogoMarque } from '../ui';
import { marqueSource } from '../../lib/marque-source';
import { dateCourte } from '../../lib/dates';

export interface SectionPourquoiLuiProps {
  pourquoi: FichePourquoi | null;
  score: FicheScore | null;
  accroche?: FicheAccroche | null;
  fuseau: string;
}

/** Nom d'affichage des trois fournisseurs connus — `providerId` sinon (jamais vide). */
const NOM_FOURNISSEUR: Record<string, string> = {
  adzuna: 'Adzuna',
  francetravail: 'France Travail',
  linkedin: 'LinkedIn',
};

/** Codes de motif de l'accroche qui ont une traduction (`campagne.fiche.opener.reasons`). */
export const MOTIFS_ACCROCHE_CONNUS: ReadonlySet<string> = new Set([
  'sans_cle',
  'json_invalide',
  'erreur_llm',
  'delai_depasse',
  'longueur',
  'fait_absent',
  'nom_propre',
  'liste_noire',
]);

export const ANGLES_ACCROCHE_CONNUS: ReadonlySet<string> = new Set(['post_reagi', 'titre', 'nomination', 'offre_emploi', 'entreprise', 'autre']);

function nomFournisseur(providerId: string | null): string | null {
  if (!providerId) return null;
  return NOM_FOURNISSEUR[providerId] ?? providerId;
}

export function SectionPourquoiLui({ pourquoi, score, accroche = null, fuseau }: SectionPourquoiLuiProps) {
  const t = useTranslations('campagne.fiche');
  const tAngles = useTranslations('reglages.ton.angles');

  return (
    <>
      <h4>{t('sections.why')}</h4>
      {pourquoi ? (
        <>
          <div className="jr-qui" style={{ alignItems: 'flex-start' }}>
            <span className="jr-tuile-logo">
              <TuileLogo marque={marqueSource(pourquoi.providerId) as TuileLogoMarque} lettre={(pourquoi.providerId ?? '?').slice(0, 1).toUpperCase()} />
            </span>
            <span style={{ whiteSpace: 'normal' }}>
              <b style={{ fontWeight: 600 }}>{pourquoi.titre ?? '—'}</b>
              <small style={{ whiteSpace: 'normal' }}>
                {[nomFournisseur(pourquoi.providerId), pourquoi.date ? dateCourte(pourquoi.date, undefined, fuseau) : null]
                  .filter(Boolean)
                  .join(' · ')}
                {pourquoi.url && (
                  <>
                    {' · '}
                    <a className="jr-lien" href={pourquoi.url} target="_blank" rel="noreferrer">
                      {t('why.link')}
                    </a>
                  </>
                )}
              </small>
            </span>
          </div>
          {score && (
            <p style={{ margin: '8px 0 0', fontSize: 13.5 }}>
              {t('score', { n: score.valeur })}
              {score.explication ? ` : ${score.explication}` : ''}
            </p>
          )}
          {pourquoi.extrait && (
            <p className="jr-secondaire" style={{ margin: '8px 0 0', fontSize: 13.5 }}>
              {pourquoi.extrait}
            </p>
          )}
        </>
      ) : (
        <p className="jr-secondaire">{t('why.empty')}</p>
      )}
      {accroche && (
        <div data-testid="accroche-ia" style={{ marginTop: 12 }}>
          <b style={{ fontWeight: 600, fontSize: 13.5 }}>{t('opener.title')}</b>
          {accroche.statut === 'pending' && <p className="jr-secondaire" style={{ margin: '4px 0 0', fontSize: 13.5 }}>{t('opener.pending')}</p>}
          {accroche.statut === 'written' && (
            <>
              <p style={{ margin: '4px 0 0', fontSize: 13.5 }}>{accroche.texte}</p>
              <p className="jr-secondaire" style={{ margin: '4px 0 0', fontSize: 12.5 }}>
                {t('opener.angle', {
                  angle: accroche.angle && ANGLES_ACCROCHE_CONNUS.has(accroche.angle) ? tAngles(accroche.angle) : t('opener.angleInconnu'),
                })}
              </p>
            </>
          )}
          {accroche.statut === 'refused' && (
            <p className="jr-secondaire" style={{ margin: '4px 0 0', fontSize: 13.5 }}>
              {t('opener.refused')}
              {accroche.motif ? ` ${accroche.motif}` : ''}
            </p>
          )}
          {(accroche.statut === 'guard_failed' || accroche.statut === 'failed') && (
            <p className="jr-secondaire" style={{ margin: '4px 0 0', fontSize: 13.5 }}>
              {t('opener.failedTitle')}{' '}
              {accroche.motif && MOTIFS_ACCROCHE_CONNUS.has(accroche.motif)
                ? t(`opener.reasons.${accroche.motif}`)
                : t('opener.unknownReason')}
            </p>
          )}
        </div>
      )}
    </>
  );
}
