'use client';

/**
 * « Vos messages de référence » : les exemples de ton de l'opérateur (ajout, modification,
 * désactivation). Un lecteur (`viewer`) voit la liste sans aucun bouton ni champ.
 */
import { useEffect, useRef, useState, useTransition } from 'react';
import { Bouton, Carte } from '../../ui';
import { actionAjouterExemple, actionBasculerExemple, actionModifierExemple, type ResultatTon } from '../../../app/actions/ton';
import { remplir } from './ton-affichage';
import type { LibellesErreursTon } from './erreurs';

export interface ExempleOperateur {
  id: string;
  body: string;
  actif: boolean;
}

export interface CarteExemplesOperateurProps {
  exemples: readonly ExempleOperateur[];
  peutModifier: boolean;
  /** Longueur maximale d'un exemple (celle de la base, lue côté serveur). */
  maxCaracteres: number;
  libelles: {
    titre: string;
    /** Déjà composé côté serveur : « 4 actifs ». */
    actifs: string;
    ajouter: string;
    aide: string;
    vide: string;
    modifier: string;
    desactiver: string;
    reactiver: string;
    inactif: string;
    champ: string;
    enregistrer: string;
    annuler: string;
    /** Gabarit `{n}` / `{max}`. */
    compteur: string;
    erreurs: LibellesErreursTon;
  };
}

const ID_AJOUTER = 'ton-exemple-ajouter';
const idModifier = (id: string) => `ton-exemple-modifier-${id}`;

/** `null` : rien en cours ; `'nouveau'` : saisie d'un nouvel exemple ; sinon l'id de l'exemple en modification. */
type Saisie = null | 'nouveau' | string;

export function CarteExemplesOperateur({ exemples, peutModifier, maxCaracteres, libelles }: CarteExemplesOperateurProps) {
  const [saisie, setSaisie] = useState<Saisie>(null);
  const [brouillon, setBrouillon] = useState('');
  const [erreur, setErreur] = useState<string | null>(null);
  const [pending, startTransition] = useTransition();

  // Le bouton qui a ouvert la saisie : à la fermeture, le focus lui revient (sinon il tombe sur <body>, WCAG 2.4.3).
  const declencheur = useRef<string | null>(null);
  useEffect(() => {
    if (saisie !== null || declencheur.current === null) return;
    const id = declencheur.current;
    declencheur.current = null;
    const rendu = requestAnimationFrame(() => document.getElementById(id)?.focus());
    return () => cancelAnimationFrame(rendu);
  }, [saisie]);

  function ouvrir(cible: string, texte: string) {
    declencheur.current = cible === 'nouveau' ? ID_AJOUTER : idModifier(cible);
    setSaisie(cible);
    setBrouillon(texte);
    setErreur(null);
  }

  function lancer(operation: () => Promise<ResultatTon>, apres?: () => void) {
    setErreur(null);
    startTransition(async () => {
      const res = await operation();
      if (res.ok) apres?.();
      else setErreur(remplir(libelles.erreurs[res.error], { max: maxCaracteres }));
    });
  }

  function enregistrer() {
    const cible = saisie;
    if (cible === null) return;
    lancer(
      () => (cible === 'nouveau' ? actionAjouterExemple(brouillon) : actionModifierExemple(cible, brouillon)),
      () => setSaisie(null),
    );
  }

  const formulaire = (
    <div className="jr-ton-saisie">
      <label htmlFor="ton-exemple-saisie" className="jr-petit jr-secondaire">
        {libelles.champ}
      </label>
      <textarea
        id="ton-exemple-saisie"
        value={brouillon}
        autoFocus
        maxLength={maxCaracteres}
        onChange={(e) => setBrouillon(e.target.value)}
      />
      <div className="jr-ton-pied">
        <span className="jr-petit jr-secondaire">{remplir(libelles.compteur, { n: brouillon.length, max: maxCaracteres })}</span>
        <span className="jr-actions">
          <Bouton taille="petit" variante="principal" disabled={pending || brouillon.trim() === ''} onClick={enregistrer}>
            {libelles.enregistrer}
          </Bouton>
          <Bouton taille="petit" disabled={pending} onClick={() => setSaisie(null)}>
            {libelles.annuler}
          </Bouton>
        </span>
      </div>
    </div>
  );

  return (
    <Carte
      entete={
        <>
          <span>
            {libelles.titre} <small>{libelles.actifs}</small>
          </span>
          {peutModifier ? (
            <div className="jr-carte-h-actions">
              <Bouton id={ID_AJOUTER} variante="principal" taille="petit" disabled={pending} onClick={() => ouvrir('nouveau', '')}>
                {libelles.ajouter}
              </Bouton>
            </div>
          ) : null}
        </>
      }
    >
      <p className="jr-ton-aide">{libelles.aide}</p>
      {erreur ? (
        <p className="jr-ton-erreur" role="alert">
          {erreur}
        </p>
      ) : null}
      {peutModifier && saisie === 'nouveau' ? formulaire : null}
      {exemples.length === 0 && saisie !== 'nouveau' ? <p className="jr-secondaire">{libelles.vide}</p> : null}
      <div className="jr-ton-exemples">
        {exemples.map((e) =>
          peutModifier && saisie === e.id ? (
            <div key={e.id}>{formulaire}</div>
          ) : (
            <div key={e.id} className={e.actif ? 'jr-ton-exemple' : 'jr-ton-exemple inactif'}>
              <p>{e.body}</p>
              {peutModifier ? (
                <div className="jr-actions">
                  <Bouton id={idModifier(e.id)} taille="petit" disabled={pending} onClick={() => ouvrir(e.id, e.body)}>
                    {libelles.modifier}
                  </Bouton>
                  <Bouton taille="petit" disabled={pending} onClick={() => lancer(() => actionBasculerExemple(e.id, !e.actif))}>
                    {e.actif ? libelles.desactiver : libelles.reactiver}
                  </Bouton>
                </div>
              ) : e.actif ? null : (
                <span className="jr-petit jr-secondaire">{libelles.inactif}</span>
              )}
            </div>
          ),
        )}
      </div>
    </Carte>
  );
}
