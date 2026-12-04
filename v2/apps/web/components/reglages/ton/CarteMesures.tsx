import type { Angle, CompteAngle, Famille } from '@jay-reach/core';
import { Carte } from '../../ui';
import { grouperMesures, remplir } from './ton-affichage';

export interface CarteMesuresLibelles {
  titre: string;
  sousTitre: string;
  /** Déjà composée côté serveur (seuil et part d'exploration y sont inscrits). */
  aide: string;
  vide: string;
  limite: string;
  colAngle: string;
  colEnvois: string;
  colReponses: string;
  colTaux: string;
  /** Gabarit `{taux}`. */
  taux: string;
  /** Gabarit `{envois}` / `{seuil}`. */
  nonMesure: string;
  /** Déjà composée côté serveur pour chaque famille : « 58 envois ». */
  envoisParFamille: Record<Famille, string>;
  familles: Record<Famille, string>;
  angles: Record<Angle, string>;
}

export interface CarteMesuresProps {
  comptes: readonly CompteAngle[];
  seuil: number;
  libelles: CarteMesuresLibelles;
}

/** « Ce qui marche » : envois et réponses par angle, groupés par famille. Lecture seule, composant serveur. */
export function CarteMesures({ comptes, seuil, libelles }: CarteMesuresProps) {
  const familles = grouperMesures(comptes, seuil);
  return (
    <Carte
      entete={
        <span>
          {libelles.titre} <small>{libelles.sousTitre}</small>
        </span>
      }
    >
      <p className="jr-ton-aide">{libelles.aide}</p>
      {familles.length === 0 ? <p className="jr-secondaire">{libelles.vide}</p> : null}
      {familles.map((f) => (
        <section key={f.famille}>
          <h2 className="jr-ton-famille">
            {libelles.familles[f.famille]} <small>{libelles.envoisParFamille[f.famille]}</small>
          </h2>
          <table className="jr-table jr-ton-table">
            <thead>
              <tr>
                <th scope="col">{libelles.colAngle}</th>
                <th scope="col" className="jr-ton-num">
                  {libelles.colEnvois}
                </th>
                <th scope="col" className="jr-ton-num">
                  {libelles.colReponses}
                </th>
                <th scope="col">{libelles.colTaux}</th>
              </tr>
            </thead>
            <tbody>
              {f.lignes.map((l) => (
                <tr key={l.angle}>
                  <td>{libelles.angles[l.angle]}</td>
                  <td className="jr-ton-num">{l.envois}</td>
                  <td className="jr-ton-num">{l.reponses}</td>
                  <td>
                    {l.taux === null ? (
                      <span className="jr-ton-seuil">{remplir(libelles.nonMesure, { envois: l.envois, seuil })}</span>
                    ) : (
                      <>
                        <span className="jr-ton-barre" aria-hidden="true">
                          <i style={{ width: `${l.taux}%` }} />
                        </span>
                        <span className="jr-ton-taux">{remplir(libelles.taux, { taux: l.taux })}</span>
                      </>
                    )}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </section>
      ))}
      {familles.length > 0 ? <p className="jr-ton-limite">{libelles.limite}</p> : null}
    </Carte>
  );
}
