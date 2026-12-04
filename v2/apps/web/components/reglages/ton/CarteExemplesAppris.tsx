'use client';

/**
 * « Exemples appris » : les accroches qui ont obtenu une réponse et sont devenues des exemples.
 * Un exemple appris se désactive seulement (il ne se réécrit pas) : un interrupteur, jamais « Modifier ».
 */
import { useState, useTransition } from 'react';
import { Carte, Interrupteur } from '../../ui';
import { actionBasculerExemple } from '../../../app/actions/ton';
import type { LibellesErreursTon } from './erreurs';

export interface ExempleAppris {
  id: string;
  body: string;
  actif: boolean;
  /** Déjà composé côté serveur : « Son poste, 2 décembre ». */
  meta: string;
}

export interface CarteExemplesApprisProps {
  exemples: readonly ExempleAppris[];
  peutModifier: boolean;
  libelles: {
    titre: string;
    sousTitre: string;
    aide: string;
    vide: string;
    actif: string;
    inactif: string;
    desactiver: string;
    reactiver: string;
    erreurs: LibellesErreursTon;
  };
}

export function CarteExemplesAppris({ exemples, peutModifier, libelles }: CarteExemplesApprisProps) {
  const [erreur, setErreur] = useState<string | null>(null);
  const [pending, startTransition] = useTransition();

  function basculer(id: string, actif: boolean) {
    setErreur(null);
    startTransition(async () => {
      const res = await actionBasculerExemple(id, actif);
      if (!res.ok) setErreur(libelles.erreurs[res.error]);
    });
  }

  return (
    <Carte
      entete={
        <span>
          {libelles.titre} <small>{libelles.sousTitre}</small>
        </span>
      }
    >
      <p className="jr-ton-aide">{libelles.aide}</p>
      {erreur ? (
        <p className="jr-ton-erreur" role="alert">
          {erreur}
        </p>
      ) : null}
      {exemples.length === 0 ? <p className="jr-secondaire">{libelles.vide}</p> : null}
      <div>
        {exemples.map((e) => (
          <div key={e.id} className={e.actif ? 'jr-ton-appris' : 'jr-ton-appris inactif'}>
            <div>
              <p>{e.body}</p>
              <div className="jr-ton-meta">{e.meta}</div>
            </div>
            <span className={e.actif ? 'jr-petit' : 'jr-petit jr-secondaire'}>{e.actif ? libelles.actif : libelles.inactif}</span>
            {peutModifier ? (
              <Interrupteur
                actif={e.actif}
                disabled={pending}
                libelle={e.actif ? libelles.desactiver : libelles.reactiver}
                onChange={(actif) => basculer(e.id, actif)}
              />
            ) : null}
          </div>
        ))}
      </div>
    </Carte>
  );
}
