import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import type { CompteAngle } from '@jay-reach/core';
import { CarteMesures, type CarteMesuresLibelles } from './CarteMesures';

const LIBELLES: CarteMesuresLibelles = {
  titre: 'Ce qui marche',
  sousTitre: 'accroches envoyées',
  aide: 'Un angle est mesuré à partir de 30 envois.',
  vide: 'Rien à mesurer.',
  limite: 'Une réponse compte quelle qu’elle soit, refus compris.',
  colAngle: 'Angle',
  colEnvois: 'Envois',
  colReponses: 'Réponses',
  colTaux: 'Taux de réponse',
  taux: '{taux} %',
  nonMesure: 'pas encore mesuré, {envois} sur {seuil}',
  envoisParFamille: { engageur: '58 envois', autre: '12 envois' },
  familles: { engageur: 'Personnes qui ont réagi à un post', autre: 'Autres sources' },
  angles: {
    post_reagi: 'Le post',
    titre: 'Son poste',
    nomination: 'Sa nomination',
    offre_emploi: 'Une offre',
    entreprise: 'Son entreprise',
    autre: 'Autre',
  },
};

const comptes: CompteAngle[] = [
  { famille: 'engageur', angle: 'post_reagi', envois: 34, reponses: 11 },
  { famille: 'engageur', angle: 'titre', envois: 14, reponses: 3 },
  { famille: 'autre', angle: 'nomination', envois: 12, reponses: 2 },
];

function rendu(c: CompteAngle[]) {
  return renderToStaticMarkup(<CarteMesures comptes={c} seuil={30} libelles={LIBELLES} />);
}

describe('la carte « Ce qui marche »', () => {
  it('montre le taux d\'un angle mesuré, avec ses envois et ses réponses', () => {
    const html = rendu(comptes);
    expect(html).toContain('32 %');
    expect(html).toContain('>34<');
    expect(html).toContain('>11<');
  });

  it('sous le seuil, dit « pas encore mesuré » avec le compte, et n\'affiche aucun pourcentage', () => {
    const html = rendu([{ famille: 'engageur', angle: 'titre', envois: 14, reponses: 3 }]);
    expect(html).toContain('pas encore mesuré, 14 sur 30');
    expect(html).not.toContain(' %<');
    expect(html).not.toContain('jr-ton-barre');
  });

  it('groupe par famille, avec le total des envois de la famille', () => {
    const html = rendu(comptes);
    expect(html).toContain('Personnes qui ont réagi à un post');
    expect(html).toContain('58 envois');
    expect(html).toContain('Autres sources');
  });

  it('porte la mention que « a répondu » inclut les refus', () => {
    expect(rendu(comptes)).toContain('refus compris');
  });

  it('sans aucun envoi, dit qu\'il n\'y a rien à mesurer, sans tableau ni mention', () => {
    const html = rendu([]);
    expect(html).toContain('Rien à mesurer.');
    expect(html).not.toContain('<table');
    expect(html).not.toContain('refus compris');
  });

  it('n\'a aucun bouton : la carte est en lecture seule', () => {
    expect(rendu(comptes)).not.toContain('<button');
  });
});
