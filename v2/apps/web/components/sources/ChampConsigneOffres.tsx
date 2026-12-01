'use client';

import { useTranslations } from 'next-intl';
import { LONGUEUR_MIN_CONSIGNE_NOTATION } from '@jay-reach/core';
import { Champ } from '../ui';

export interface ChampConsigneOffresProps {
  readonly valeur: string;
  readonly onChange: (valeur: string) => void;
  readonly disabled?: boolean;
  /** Nom de la source dont la consigne a été recopiée pour pré-remplir le champ ; `undefined` hors pré-remplissage. */
  readonly copieeDe?: string;
}

/**
 * Consigne de notation d'une source d'offres : le modèle la lit avec chaque offre
 * pour lui donner une note. Sans elle (moins de `LONGUEUR_MIN_CONSIGNE_NOTATION`
 * caractères), les offres de la source ne sont jamais jugées.
 */
export function ChampConsigneOffres({ valeur, onChange, disabled, copieeDe }: ChampConsigneOffresProps) {
  const t = useTranslations('campagne.sources');
  const idAide = 'champ-consigne-offres-aide';
  return (
    <div>
      <Champ libelle={t('drawer.consigne')} id="champ-consigne-offres">
        <textarea
          id="champ-consigne-offres"
          rows={8}
          style={{ resize: 'vertical' }}
          value={valeur}
          disabled={disabled}
          aria-describedby={idAide}
          onChange={(e) => onChange(e.target.value)}
        />
      </Champ>
      <div className="jr-aide" id={idAide}>
        {t('drawer.consigneHint', { min: LONGUEUR_MIN_CONSIGNE_NOTATION })}
      </div>
      <div className="jr-aide">
        {t('drawer.consigneCount', { n: valeur.trim().length, min: LONGUEUR_MIN_CONSIGNE_NOTATION })}
      </div>
      {copieeDe !== undefined && <div className="jr-aide">{t('drawer.consigneCopiee', { source: copieeDe })}</div>}
    </div>
  );
}
