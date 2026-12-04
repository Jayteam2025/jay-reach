import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import { CarteExemplesOperateur, type CarteExemplesOperateurProps } from './CarteExemplesOperateur';

// L'écriture n'est pas le sujet : ce test juge ce que la carte MONTRE.
vi.mock('../../../app/actions/ton', () => ({
  actionAjouterExemple: async () => ({ ok: true }),
  actionModifierExemple: async () => ({ ok: true }),
  actionBasculerExemple: async () => ({ ok: true }),
}));

const LIBELLES: CarteExemplesOperateurProps['libelles'] = {
  titre: 'Vos messages de référence',
  actifs: '1 actif',
  ajouter: 'Ajouter un exemple',
  aide: 'Collez trois à cinq messages.',
  vide: 'Aucun message de référence pour l’instant.',
  modifier: 'Modifier',
  desactiver: 'Désactiver',
  reactiver: 'Réactiver',
  inactif: 'Désactivé',
  champ: 'Texte du message',
  enregistrer: 'Enregistrer',
  annuler: 'Annuler',
  compteur: '{n} caractères sur {max}',
  erreurs: { forbidden: 'Droit requis.', invalid: 'Invalide.', notFound: 'Introuvable.', unknown: 'Échec.' },
};

const exemples = [
  { id: 'a', body: 'Salut Camille, une question courte ?', actif: true },
  { id: 'b', body: 'Bonjour Thomas, un message désactivé.', actif: false },
];

function rendu(peutModifier: boolean, liste = exemples) {
  return renderToStaticMarkup(
    <CarteExemplesOperateur exemples={liste} peutModifier={peutModifier} maxCaracteres={1000} libelles={LIBELLES} />,
  );
}

describe('la carte des messages de référence', () => {
  it('un admin voit Ajouter, et Modifier et Désactiver sur un exemple actif', () => {
    const html = rendu(true);
    expect(html).toContain('Ajouter un exemple');
    expect(html).toContain('Modifier');
    expect(html).toContain('Désactiver');
  });

  it('les boutons qui ouvrent la saisie ont un id : le focus leur revient à la fermeture', () => {
    const html = rendu(true);
    expect(html).toContain('id="ton-exemple-ajouter"');
    expect(html).toMatch(/id="ton-exemple-modifier-[^"]+"/);
  });

  it('un exemple désactivé propose de le réactiver et se montre en retrait', () => {
    const html = rendu(true);
    expect(html).toContain('Réactiver');
    expect(html).toContain('jr-ton-exemple inactif');
  });

  it('un viewer voit les textes sans aucun bouton ni champ', () => {
    const html = rendu(false);
    expect(html).toContain('Salut Camille');
    expect(html).toContain('Bonjour Thomas');
    expect(html).not.toContain('<button');
    expect(html).not.toContain('<textarea');
    expect(html).not.toContain('Ajouter un exemple');
  });

  it('un viewer voit qu\'un exemple est désactivé', () => {
    expect(rendu(false)).toContain('Désactivé');
  });

  it('sans exemple, dit que la liste est vide', () => {
    expect(rendu(true, [])).toContain('Aucun message de référence pour l’instant.');
  });
});
