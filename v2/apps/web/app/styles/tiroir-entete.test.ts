/**
 * `.jr-tiroir .entete` s'appliquait à TOUT descendant nommé `.entete`, dont l'en-tête d'un message
 * (`.jr-message .entete`) dans le corps du tiroir : padding, bordure et alignement du tiroir y fuyaient.
 * La règle ne vise plus que l'en-tête du tiroir lui-même.
 */
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

const css = readFileSync(new URL('./composants.css', import.meta.url), 'utf8');

describe('en-tête du tiroir', () => {
  it('les règles visent l’enfant direct du tiroir', () => {
    expect(css).toContain('.jr-tiroir > .entete {');
    expect(css).toContain('.jr-tiroir > .entete h2');
    expect(css).toContain('.jr-tiroir > .entete p');
  });

  it('plus aucune règle ne vise tout descendant .entete du tiroir', () => {
    expect(css).not.toMatch(/\.jr-tiroir \.entete/);
  });
});
