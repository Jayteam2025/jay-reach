'use client';

/**
 * Interrupteur « Jay Reach vérifie les adresses que j'ajoute ou j'importe » (Réglages › Fournisseurs,
 * sous la carte Reoon). Il ne fait que poser le réglage : la vérification elle-même reste portée par
 * le balayage du worker. Sans clé Reoon, l'interrupteur est éteint et grisé.
 */
import { useState, useTransition } from 'react';
import { Carte, Interrupteur } from '../ui';
import { actionEcrireVerificationAdresses } from '../../app/actions/verification-adresses';

export interface VerificationAdressesProps {
  actif: boolean;
  cleReoon: boolean;
  /** Le rôle `operator` écrit le réglage ; un `viewer` voit l'état sans pouvoir le changer. */
  peutModifier: boolean;
  libelles: { libelle: string; aide: string; aideSansCle: string };
}

export function VerificationAdresses({ actif, cleReoon, peutModifier, libelles }: VerificationAdressesProps) {
  const [etat, setEtat] = useState(actif && cleReoon);
  const [erreur, setErreur] = useState<string | null>(null);
  const [pending, startTransition] = useTransition();

  function basculer(vise: boolean) {
    setErreur(null);
    startTransition(async () => {
      const res = await actionEcrireVerificationAdresses(vise);
      if (res.ok) setEtat(vise);
      else setErreur(res.error);
    });
  }

  return (
    <Carte>
      <div className="jr-pause-ligne">
        <div className="texte">
          <b>{libelles.libelle}</b>
          <small className="jr-secondaire jr-etat-detail">{cleReoon ? libelles.aide : libelles.aideSansCle}</small>
          {erreur && (
            <small className="jr-texte-erreur jr-etat-detail" role="alert">
              {erreur}
            </small>
          )}
        </div>
        <Interrupteur
          actif={etat}
          libelle={libelles.libelle}
          disabled={!cleReoon || !peutModifier || pending}
          onChange={basculer}
        />
      </div>
    </Carte>
  );
}
