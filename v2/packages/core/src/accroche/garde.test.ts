import { describe, expect, it } from 'vitest';
import { garder, LISTE_NOIRE_DEFAUT } from './garde.js';
import type { EntreesAccroche, SortieAccroche } from './types.js';

const e: EntreesAccroche = { prenom: 'Claire', titre: 'DRH adjointe', entreprise: 'Néolia' };
const listeBlanche: string[] = [];
const opts = { plafond: 300, listeBlanche, listeNoire: [...LISTE_NOIRE_DEFAUT] };
const faitParDefaut = { champ: 'entreprise', valeur: 'Néolia' };
const sortie = (phrase: string, faits: { champ: string; valeur: string }[] = [faitParDefaut]): SortieAccroche => ({
  angle: 'entreprise',
  phrase,
  faits,
});

describe('garder', () => {
  it('accepte une phrase conforme', () => {
    expect(garder(sortie('Votre rôle chez Néolia est passionnant.', [{ champ: 'entreprise', valeur: 'néolia' }]), e, opts)).toEqual({ ok: true });
  });

  it('rejette une phrase de 301 caractères pour un plafond de 300', () => {
    expect(garder(sortie('a'.repeat(301)), e, opts)).toEqual({ ok: false, motif: 'longueur' });
    expect(garder(sortie('a'.repeat(300)), e, opts)).toEqual({ ok: true });
  });

  it("rejette un fait dont la valeur n'est pas dans le champ cité", () => {
    expect(garder(sortie('ok', [{ champ: 'entreprise', valeur: 'Orbitale' }]), e, opts)).toEqual({ ok: false, motif: 'fait_absent' });
    expect(garder(sortie('ok', [{ champ: 'inconnu', valeur: 'x' }]), e, opts)).toEqual({ ok: false, motif: 'fait_absent' });
  });

  it('rejette « chez Orbitale » quand l\'entreprise est « Néolia »', () => {
    expect(garder(sortie('Votre travail chez Orbitale est remarquable.'), e, opts)).toEqual({ ok: false, motif: 'nom_propre' });
  });

  it('accepte un nom propre accentué ou en casse différente présent dans les champs', () => {
    expect(garder(sortie('Votre travail chez NEOLIA est remarquable.'), e, opts)).toEqual({ ok: true });
  });

  it('accepte « Bravo pour… » en début de phrase et après un point', () => {
    expect(garder(sortie('Bravo pour votre parcours. Merci pour cela !'), e, opts)).toEqual({ ok: true });
  });

  it('accepte un sigle présent dans le titre (« DRH »)', () => {
    expect(garder(sortie('Le métier de DRH est exigeant.'), e, opts)).toEqual({ ok: true });
  });

  it('rejette un sigle absent, même en début de phrase', () => {
    expect(garder(sortie('PME en croissance, bravo.'), e, opts)).toEqual({ ok: false, motif: 'nom_propre' });
  });

  it('accepte un nom propre de la liste blanche', () => {
    expect(garder(sortie('Vous travaillez en Belgique.'), e, { ...opts, listeBlanche: ['Belgique'] })).toEqual({ ok: true });
  });

  it('rejette « je me permets » (liste noire), apostrophe typographique comprise', () => {
    expect(garder(sortie('je me permets de vous écrire'), e, opts)).toEqual({ ok: false, motif: 'liste_noire' });
    expect(garder(sortie('n’hésitez pas à répondre'), e, opts)).toEqual({ ok: false, motif: 'liste_noire' });
    expect(garder(sortie('un tiret — long'), e, opts)).toEqual({ ok: false, motif: 'liste_noire' });
  });

  it('rejette « 10 millions » absent des champs', () => {
    expect(garder(sortie('Vos 10 millions de chiffre.'), e, opts)).toEqual({ ok: false, motif: 'fait_absent' });
  });

  it('accepte un nombre présent dans le titre', () => {
    const e2: EntreesAccroche = { ...e, titre: 'Directeur de 10 agences' };
    expect(garder(sortie('Vos 10 agences, bravo.'), e2, opts)).toEqual({ ok: true });
  });

  it('rejette une phrase sans aucun fait', () => {
    expect(garder(sortie('Votre travail chez Néolia.', []), e, opts)).toEqual({ ok: false, motif: 'fait_absent' });
  });

  it("rejette une valeur de fait qui n'est qu'un morceau de mot", () => {
    expect(garder(sortie('ok', [{ champ: 'entreprise', valeur: 'e' }]), e, opts)).toEqual({ ok: false, motif: 'fait_absent' });
  });

  it('contrôle « Orbitale » après « M. »', () => {
    expect(garder(sortie('Bonjour M. Orbitale.'), e, opts)).toEqual({ ok: false, motif: 'nom_propre' });
  });

  it('ne contrôle pas le mot après un saut de ligne', () => {
    expect(garder(sortie('Bonjour\nMerci pour votre travail.'), e, opts)).toEqual({ ok: true });
  });

  it('applique la longueur avant les autres contrôles', () => {
    expect(garder(sortie('Orbitale ' + 'a'.repeat(300)), e, opts)).toEqual({ ok: false, motif: 'longueur' });
  });

  it('laisse passer un refus', () => {
    expect(garder({ refus: 'rien' }, e, opts)).toEqual({ ok: true });
  });
});
