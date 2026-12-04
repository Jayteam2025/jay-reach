import { describe, expect, it } from 'vitest';
import { libelleDemande } from './demande-ajout';

const t = (cle: string) => cle;

describe('libelleDemande', () => {
  it('une demande en attente : à lire, avec ou sans post, jamais retirable', () => {
    expect(libelleDemande({ status: 'en_attente', motif: null, postUrl: 'p' }, 10, t)).toEqual({ ton: 'li', puce: 'puces.aLire', motif: 'motifs.aLireAvecPost', retirable: false });
    expect(libelleDemande({ status: 'en_attente', motif: null, postUrl: null }, 10, t).motif).toBe('motifs.aLire');
  });
  it('budget épuisé ou session absente : en attente, avec le motif', () => {
    expect(libelleDemande({ status: 'en_attente', motif: null, postUrl: null }, 0, t)).toMatchObject({ ton: 'attention', motif: 'motifs.budgetEpuise' });
    expect(libelleDemande({ status: 'en_attente', motif: 'session_absente', postUrl: null }, 10, t)).toMatchObject({ ton: 'attention', motif: 'motifs.session_absente' });
  });
  it('un échec connu est traduit, un texte libre stocké ne sort jamais tel quel', () => {
    expect(libelleDemande({ status: 'echec', motif: 'profil_introuvable', postUrl: null }, 10, t)).toEqual({ ton: 'erreur', puce: 'puces.profilIntrouvable', motif: 'motifs.profil_introuvable', retirable: true });
    expect(libelleDemande({ status: 'echec', motif: 'liste_introuvable', postUrl: null }, 10, t).motif).toBe('motifs.liste_introuvable');
    expect(libelleDemande({ status: 'echec', motif: 'Lecture impossible : plusieurs essais ont échoué.', postUrl: null }, 10, t).motif).toBe('motifs.autre');
  });
  it('un refus de la garde est traduit, un motif inconnu donne le libellé générique', () => {
    expect(libelleDemande({ status: 'refuse', motif: 'deja_ailleurs', postUrl: null }, 10, t)).toEqual({ ton: 'gris', puce: 'puces.refuse', motif: 'motifs.deja_ailleurs', retirable: true });
    expect(libelleDemande({ status: 'refuse', motif: 'autre_chose', postUrl: null }, 10, t).motif).toBe('motifs.refusAutre');
  });
});
