import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import type { EtapeVue, VueSequence } from '@jay-reach/core';

vi.mock('next-intl', () => ({
  useTranslations: () => (cle: string) => cle,
}));
vi.mock('../../app/actions/step-message', () => ({ actionDeplacerEtape: vi.fn() }));

import { FluxSequence } from './FluxSequence';

const etape = (position: number): EtapeVue => ({
  id: `etape-${position}`,
  position,
  canal: 'email',
  canalDetaille: 'email',
  titreCode: 'etape',
  sujet: null,
  corps: 'Bonjour',
  delaiHeures: 48,
  passes: 0,
  repondusIci: { total: 0, contacts: [] },
});

const vue = (n: number, ordreFige: boolean): VueSequence => ({
  sources: [],
  qualifies: 0,
  etapes: Array.from({ length: n }, (_, i) => etape(i + 1)),
  finDeSequence: { termines: 0 },
  listeSource: null,
  ordreFige,
});

const rendre = (n: number, ordreFige = false) =>
  renderToStaticMarkup(<FluxSequence campagneId="c" vue={vue(n, ordreFige)} />);

/** Découpe le HTML par carte pour inspecter les flèches de chacune. */
const cartes = (html: string) => html.split('class="jr-etape"').slice(1);

describe('Flèches de réordonnancement', () => {
  it('la 1re carte n a pas Monter, la 3e n a pas Descendre, celle du milieu a les deux', () => {
    const [a, b, c] = cartes(rendre(3));
    expect(a).not.toContain('card.moveUp');
    expect(a).toContain('card.moveDown');
    expect(b).toContain('card.moveUp');
    expect(b).toContain('card.moveDown');
    expect(c).toContain('card.moveUp');
    expect(c).not.toContain('card.moveDown');
  });

  it('une seule étape : aucune flèche', () => {
    const html = rendre(1);
    expect(html).not.toContain('card.moveUp');
    expect(html).not.toContain('card.moveDown');
  });

  it('ordre figé : boutons disabled et mention affichée', () => {
    const html = rendre(3, true);
    expect(html).toContain('flow.orderLocked');
    const boutons = html.match(/<button[^>]*aria-label="card\.move(Up|Down)"[^>]*>/g) ?? [];
    expect(boutons).toHaveLength(4);
    for (const b of boutons) expect(b).toContain('disabled');
  });

  it('ordre libre : pas de mention, boutons actifs', () => {
    const html = rendre(3);
    expect(html).not.toContain('flow.orderLocked');
    const boutons = html.match(/<button[^>]*aria-label="card\.move(Up|Down)"[^>]*>/g) ?? [];
    expect(boutons).toHaveLength(4);
    for (const b of boutons) expect(b).not.toContain('disabled');
  });
});
