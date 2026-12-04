import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import { CarteRegles, type CarteReglesProps } from './CarteRegles';

vi.mock('../../../app/actions/ton', () => ({
  actionEcrireRegles: async () => ({ ok: true }),
}));

const LIBELLES: CarteReglesProps['libelles'] = {
  titre: 'Règles de style',
  aide: 'Ce que l’IA doit toujours faire.',
  champ: 'Vos règles',
  vide: 'Aucune règle pour l’instant.',
  compteur: '{n} caractères sur {max}',
  enregistrer: 'Enregistrer les règles',
  enregistre: 'Règles enregistrées.',
  erreurs: { forbidden: 'Droit requis.', invalid: 'Invalide.', notFound: 'Introuvable.', unknown: 'Échec.' },
};

function rendu(peutModifier: boolean, regles: string) {
  return renderToStaticMarkup(<CarteRegles regles={regles} peutModifier={peutModifier} maxCaracteres={2000} libelles={LIBELLES} />);
}

describe('la carte des règles de style', () => {
  it('un admin a un champ, le compteur sur la borne, et le bouton', () => {
    const html = rendu(true, 'Une seule question.');
    expect(html).toContain('<textarea');
    expect(html).toContain('19 caractères sur 2000');
    expect(html).toContain('Enregistrer les règles');
  });

  it('un viewer lit les règles sans champ ni bouton', () => {
    const html = rendu(false, 'Une seule question.');
    expect(html).toContain('Une seule question.');
    expect(html).not.toContain('<textarea');
    expect(html).not.toContain('<button');
  });

  it('un viewer sans règle lit qu\'il n\'y en a pas', () => {
    expect(rendu(false, '')).toContain('Aucune règle pour l’instant.');
  });
});
