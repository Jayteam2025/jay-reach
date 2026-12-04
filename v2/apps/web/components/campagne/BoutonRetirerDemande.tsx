'use client';

import { useState, useTransition } from 'react';
import { useTranslations } from 'next-intl';
import { Bouton } from '../ui';
import { actionRetirerDemandeAjout } from '../../app/actions/ajout-manuel';

/** Retire une demande d'ajout en échec ou refusée ; le contact est conservé. */
export function BoutonRetirerDemande({ campagneId, demandeId }: { campagneId: string; demandeId: string }) {
  const t = useTranslations('ajoutManuel');
  const [pending, startTransition] = useTransition();
  const [erreur, setErreur] = useState<string | null>(null);

  function retirer() {
    setErreur(null);
    startTransition(async () => {
      const r = await actionRetirerDemandeAjout(campagneId, demandeId);
      // Succès : `actionRetirerDemandeAjout` revalide la page, la ligne disparaît d'elle-même.
      if (r.ok) return;
      setErreur(
        r.messageKey === 'ajoutManuel.retraitEnAttente'
          ? t('retraitEnAttente')
          : r.messageKey === 'ajoutManuel.demandeIntrouvable'
            ? t('demandeIntrouvable')
            : r.messageKey === 'ajoutManuel.erreurInattendue'
              ? t('erreurInattendue')
              : r.error,
      );
    });
  }

  return (
    <>
      <Bouton taille="petit" onClick={retirer} disabled={pending}>
        {t('enCours.retirer')}
      </Bouton>
      {erreur && (
        <span className="jr-aide-erreur" role="alert">
          {erreur}
        </span>
      )}
    </>
  );
}
