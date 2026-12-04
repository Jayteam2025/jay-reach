import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import { CarteExemplesAppris, type CarteExemplesApprisProps } from './CarteExemplesAppris';

vi.mock('../../../app/actions/ton', () => ({
  actionBasculerExemple: async () => ({ ok: true }),
}));

const LIBELLES: CarteExemplesApprisProps['libelles'] = {
  titre: 'Exemples appris',
  sousTitre: 'accroches qui ont obtenu une réponse',
  aide: 'Les plus récents s’ajoutent.',
  vide: 'Aucun exemple appris pour l’instant.',
  actif: 'Actif',
  inactif: 'Désactivé',
  desactiver: 'Désactiver cet exemple',
  reactiver: 'Réactiver cet exemple',
  erreurs: { forbidden: 'Droit requis.', invalid: 'Invalide.', notFound: 'Introuvable.', unknown: 'Échec.' },
};

const exemples = [
  { id: 'a', body: 'Votre post sur l’onboarding m’a fait réfléchir.', actif: true, meta: 'Le post, 2 décembre' },
  { id: 'b', body: 'Nouveau poste, félicitations.', actif: false, meta: 'Sa nomination, 28 novembre' },
];

function rendu(peutModifier: boolean, liste = exemples) {
  return renderToStaticMarkup(<CarteExemplesAppris exemples={liste} peutModifier={peutModifier} libelles={LIBELLES} />);
}

describe('la carte des exemples appris', () => {
  it('montre l\'angle et la date de chaque exemple', () => {
    const html = rendu(true);
    expect(html).toContain('Le post, 2 décembre');
    expect(html).toContain('Sa nomination, 28 novembre');
  });

  it('un exemple appris se désactive seulement : jamais de bouton Modifier ni de champ', () => {
    const html = rendu(true);
    expect(html).not.toContain('Modifier');
    expect(html).not.toContain('<textarea');
    expect(html).toContain('role="switch"');
  });

  it('l\'interrupteur dit l\'action possible et reflète l\'état', () => {
    const html = rendu(true);
    expect(html).toContain('aria-label="Désactiver cet exemple"');
    expect(html).toContain('aria-label="Réactiver cet exemple"');
    expect(html).toContain('jr-ton-appris inactif');
  });

  it('un viewer voit l\'état sans aucun interrupteur', () => {
    const html = rendu(false);
    expect(html).toContain('Actif');
    expect(html).toContain('Désactivé');
    expect(html).not.toContain('<button');
  });

  it('sans exemple appris, dit comment ils apparaissent', () => {
    expect(rendu(true, [])).toContain('Aucun exemple appris pour l’instant.');
  });
});
