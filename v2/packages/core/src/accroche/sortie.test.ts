import { describe, expect, it } from 'vitest';
import { analyserSortie } from './sortie.js';

const json = '{"angle":"titre","phrase":"Bravo pour votre rôle.","faits":[{"champ":"titre","valeur":"DRH"}]}';

describe('analyserSortie', () => {
  it('accepte un JSON entouré de clôtures', () => {
    const r = analyserSortie('Voici :\n```json\n' + json + '\n```\n');
    expect(r).toEqual({
      ok: true,
      valeur: { angle: 'titre', phrase: 'Bravo pour votre rôle.', faits: [{ champ: 'titre', valeur: 'DRH' }] },
    });
  });

  it('accepte un refus', () => {
    expect(analyserSortie('{"refus":"rien de citable"}')).toEqual({ ok: true, valeur: { refus: 'rien de citable' } });
  });

  it('refuse un angle inconnu avec un message qui le nomme', () => {
    const r = analyserSortie('{"angle":"meteo","phrase":"x","faits":[]}');
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.erreur).toContain('meteo');
  });

  it("refuse un texte qui n'est pas du JSON", () => {
    const r = analyserSortie('Bonjour');
    expect(r.ok).toBe(false);
  });

  it('refuse un objet sans phrase', () => {
    const r = analyserSortie('{"angle":"titre","faits":[]}');
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.erreur).toContain('phrase');
  });
});
