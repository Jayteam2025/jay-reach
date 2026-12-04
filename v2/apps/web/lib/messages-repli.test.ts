import { describe, it, expect } from 'vitest';
import { avecRepliFrancais } from './messages-repli';

const fr = { a: { x: 'fr x', y: 'fr y' }, b: 'fr b', seulFr: { z: 'fr z' } };

describe('avecRepliFrancais', () => {
  it('une clé seulement en français ressort en français', () => {
    const r = avecRepliFrancais(fr, { a: { x: 'autre x' } }) as { a: { x: string; y: string }; b: string; seulFr: { z: string } };
    expect(r.a.y).toBe('fr y');
    expect(r.b).toBe('fr b');
    expect(r.seulFr.z).toBe('fr z');
  });

  it("une clé présente dans la langue garde sa valeur", () => {
    const r = avecRepliFrancais(fr, { a: { x: 'autre x' }, b: 'autre b' }) as { a: { x: string }; b: string };
    expect(r.a.x).toBe('autre x');
    expect(r.b).toBe('autre b');
  });

  it('ne modifie aucun des deux catalogues', () => {
    const autre = { a: { x: 'autre x' } };
    avecRepliFrancais(fr, autre);
    expect(fr.a.y).toBe('fr y');
    expect(autre).toEqual({ a: { x: 'autre x' } });
  });
});
