'use client';

import { useLocale, useTranslations } from 'next-intl';
import type { FicheTaille } from '@jay-reach/core';
import { decrireTaille } from '../../lib/taille-entreprise';
import { CleValeur } from '../ui';

export interface SectionEntrepriseProps {
  taille: FicheTaille | null;
  /** Fuseau de l'organisation : formate la date du relevé. */
  fuseau: string;
}

/** Bloc Entreprise : aucune ligne pour une donnée nulle (jamais « 0 » ni « null »). Rien du tout sans statut de taille. */
export function SectionEntreprise({ taille, fuseau }: SectionEntrepriseProps) {
  const t = useTranslations('campagne.fiche.company');
  const locale = useLocale();
  if (!taille) return null;
  const d = decrireTaille(taille);
  const nom = taille.entreprise?.nom ?? null;
  const url = taille.entreprise?.urlLinkedIn ?? null;
  const jour = d.mesureeLe
    ? new Intl.DateTimeFormat(locale, { day: '2-digit', month: '2-digit', year: 'numeric', timeZone: fuseau }).format(d.mesureeLe)
    : null;

  return (
    <>
      <h4>{t('title')}</h4>
      {nom && (
        <CleValeur
          libelle={t('name')}
          valeur={
            url ? (
              <a className="jr-lien" href={url} target="_blank" rel="noopener noreferrer">
                {nom}
              </a>
            ) : (
              nom
            )
          }
        />
      )}
      {d.inconnue ? (
        <>
          <CleValeur libelle={t('size')} valeur={t('unknown')} />
          {d.motif && <p className="jr-secondaire" style={{ margin: '8px 0 0', fontSize: 13.5 }}>{t(`reason.${d.motif}`)}</p>}
        </>
      ) : (
        <>
          {d.categorie && <CleValeur libelle={t('size')} valeur={t(`category.${d.categorie}`)} />}
          {d.tranche && (
            <CleValeur
              libelle={t('headcount')}
              valeur={d.tranche.ouverte || d.tranche.max === null ? t('rangeOpen', { min: d.tranche.min }) : t('range', { min: d.tranche.min, max: d.tranche.max })}
            />
          )}
          {d.commerciaux !== null && <CleValeur libelle={t('sales')} valeur={t('salesValue', { n: d.commerciaux })} />}
          {d.commerciauxNonMesures && <p className="jr-secondaire" style={{ margin: '8px 0 0', fontSize: 13.5 }}>{t('reason.comptage_illisible')}</p>}
          {jour && <p className="jr-secondaire" style={{ margin: '8px 0 0', fontSize: 13.5 }}>{t('measuredOn', { date: jour })}</p>}
        </>
      )}
    </>
  );
}
