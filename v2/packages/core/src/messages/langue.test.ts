import { describe, expect, it } from 'vitest';
import { normaliserLangue } from './langue.js';

describe('normaliserLangue', () => {
  it.each([
    ['fr', 'fr'], ['EN', 'en'], ['nl-BE', 'nl'], ['en_GB', 'en'], ['de', 'fr'], ['', 'fr'], [null, 'fr'], [undefined, 'fr'],
  ] as const)('%s -> %s', (entree, attendu) => {
    expect(normaliserLangue(entree)).toBe(attendu);
  });
});
