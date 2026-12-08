'use client';

import { useState, useTransition } from 'react';
import { useTranslations } from 'next-intl';
import { Bouton } from '../ui';
import { actionDeplacerEtape } from '../../app/actions/step-message';

export interface DeplacerEtapeProps {
  readonly campagneId: string;
  readonly etapeId: string;
  readonly estPremiere: boolean;
  readonly estDerniere: boolean;
  readonly ordreFige: boolean;
}

/**
 * Flèches monter / descendre d'une carte de séquence. Les deux boutons se
 * désactivent pendant l'appel ; un refus de l'action (ordre figé, invitation
 * LinkedIn, étape introuvable) s'affiche dans la même notification d'erreur
 * que le tiroir d'étape.
 */
export function DeplacerEtape({ campagneId, etapeId, estPremiere, estDerniere, ordreFige }: DeplacerEtapeProps) {
  const t = useTranslations('campagne.sequence');
  const [pending, startTransition] = useTransition();
  const [erreur, setErreur] = useState<string | null>(null);

  if (estPremiere && estDerniere) return null;

  function deplacer(sens: 'haut' | 'bas') {
    setErreur(null);
    startTransition(async () => {
      const res = await actionDeplacerEtape(campagneId, etapeId, sens);
      if (!res.ok) setErreur(res.code === 'reessayer' ? t('drawer.errorRetryGeneric') : res.error);
    });
  }

  const inactif = pending || ordreFige;
  return (
    <>
    <span className="jr-deplacer">
      {!estPremiere && (
        <Bouton variante="discret" taille="petit" aria-label={t('card.moveUp')} disabled={inactif} onClick={() => deplacer('haut')}>
          ↑
        </Bouton>
      )}
      {!estDerniere && (
        <Bouton variante="discret" taille="petit" aria-label={t('card.moveDown')} disabled={inactif} onClick={() => deplacer('bas')}>
          ↓
        </Bouton>
      )}
    </span>
    {erreur && (
      <span className="jr-deplacer-erreur" role="alert">
        {erreur}
      </span>
    )}
    </>
  );
}
