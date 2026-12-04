'use client';

/** « Règles de style » : un texte libre (`ton_regles`). Un lecteur le voit en lecture seule, sans champ. */
import { useState, useTransition } from 'react';
import { Bouton, Carte } from '../../ui';
import { actionEcrireRegles } from '../../../app/actions/ton';
import { remplir } from './ton-affichage';
import type { LibellesErreursTon } from './erreurs';

export interface CarteReglesProps {
  regles: string;
  peutModifier: boolean;
  maxCaracteres: number;
  libelles: {
    titre: string;
    aide: string;
    champ: string;
    vide: string;
    /** Gabarit `{n}` / `{max}`. */
    compteur: string;
    enregistrer: string;
    enregistre: string;
    erreurs: LibellesErreursTon;
  };
}

export function CarteRegles({ regles, peutModifier, maxCaracteres, libelles }: CarteReglesProps) {
  const [texte, setTexte] = useState(regles);
  const [message, setMessage] = useState<{ ton: 'ok' | 'erreur'; texte: string } | null>(null);
  const [pending, startTransition] = useTransition();

  function enregistrer() {
    setMessage(null);
    startTransition(async () => {
      const res = await actionEcrireRegles(texte);
      setMessage(
        res.ok
          ? { ton: 'ok', texte: libelles.enregistre }
          : { ton: 'erreur', texte: remplir(libelles.erreurs[res.error], { max: maxCaracteres }) },
      );
    });
  }

  return (
    <Carte titre={libelles.titre} className="jr-ton-regles">
      <p className="jr-ton-aide">{libelles.aide}</p>
      {peutModifier ? (
        <>
          <label htmlFor="ton-regles" className="jr-petit jr-secondaire">
            {libelles.champ}
          </label>
          <textarea id="ton-regles" value={texte} maxLength={maxCaracteres} onChange={(e) => setTexte(e.target.value)} />
          <div className="jr-ton-pied">
            <span className="jr-petit jr-secondaire">{remplir(libelles.compteur, { n: texte.length, max: maxCaracteres })}</span>
            <Bouton taille="petit" disabled={pending || texte === regles} onClick={enregistrer}>
              {libelles.enregistrer}
            </Bouton>
          </div>
          {message ? (
            <p className={message.ton === 'erreur' ? 'jr-ton-erreur' : 'jr-petit jr-secondaire'} role={message.ton === 'erreur' ? 'alert' : 'status'}>
              {message.texte}
            </p>
          ) : null}
        </>
      ) : regles.trim() === '' ? (
        <p className="jr-secondaire">{libelles.vide}</p>
      ) : (
        <p className="jr-ton-regles-texte">{regles}</p>
      )}
    </Carte>
  );
}
