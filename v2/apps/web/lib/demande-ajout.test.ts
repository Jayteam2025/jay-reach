import { describe, expect, it } from 'vitest';
import { libelleDemande, peutAjouterPersonnes } from './demande-ajout';

const t = (cle: string) => cle;

describe('libelleDemande', () => {
  it('une demande en attente : à lire, avec ou sans post, jamais retirable', () => {
    expect(libelleDemande({ status: 'en_attente', motif: null, postUrl: 'p', lireProfil: true }, 10, t)).toEqual({ ton: 'li', puce: 'puces.aLire', motif: 'motifs.aLireAvecPost', retirable: false });
    expect(libelleDemande({ status: 'en_attente', motif: null, postUrl: null, lireProfil: true }, 10, t).motif).toBe('motifs.aLire');
  });
  it('budget épuisé ou session absente : en attente, avec le motif', () => {
    expect(libelleDemande({ status: 'en_attente', motif: null, postUrl: null, lireProfil: true }, 0, t)).toMatchObject({ ton: 'attention', motif: 'motifs.budgetEpuise' });
    expect(libelleDemande({ status: 'en_attente', motif: 'session_absente', postUrl: null, lireProfil: true }, 10, t)).toMatchObject({ ton: 'attention', motif: 'motifs.session_absente' });
  });
  it('un échec connu est traduit, un texte libre stocké ne sort jamais tel quel', () => {
    expect(libelleDemande({ status: 'echec', motif: 'profil_introuvable', postUrl: null, lireProfil: true }, 10, t)).toEqual({ ton: 'erreur', puce: 'puces.profilIntrouvable', motif: 'motifs.profil_introuvable', retirable: true });
    expect(libelleDemande({ status: 'echec', motif: 'liste_introuvable', postUrl: null, lireProfil: true }, 10, t).motif).toBe('motifs.liste_introuvable');
    expect(libelleDemande({ status: 'echec', motif: 'Lecture impossible : plusieurs essais ont échoué.', postUrl: null, lireProfil: true }, 10, t).motif).toBe('motifs.autre');
    for (const code of ['essais_epuises', 'enregistrement_refuse', 'collecte_illisible', 'prenom_manquant', 'post_invalide']) {
      expect(libelleDemande({ status: 'echec', motif: code, postUrl: null, lireProfil: true }, 10, t).motif).toBe(`motifs.${code}`);
    }
  });
  it('un refus de la garde est traduit, un motif inconnu donne le libellé générique', () => {
    expect(libelleDemande({ status: 'refuse', motif: 'deja_ailleurs', postUrl: null, lireProfil: true }, 10, t)).toEqual({ ton: 'gris', puce: 'puces.refuse', motif: 'motifs.deja_ailleurs', retirable: true });
    expect(libelleDemande({ status: 'refuse', motif: 'autre_chose', postUrl: null, lireProfil: true }, 10, t).motif).toBe('motifs.refusAutre');
  });

  it('un post seul : ni session ni budget en jeu, même avec un ancien motif de session ou zéro profil lisible', () => {
    const attendu = { ton: 'li', puce: 'puces.enAttente', motif: 'motifs.postSeul', retirable: false };
    expect(libelleDemande({ status: 'en_attente', motif: null, postUrl: 'p', lireProfil: false }, 0, t)).toEqual(attendu);
    expect(libelleDemande({ status: 'en_attente', motif: 'session_absente', postUrl: 'p', lireProfil: false }, 0, t)).toEqual(attendu);
  });
});

describe('peutAjouterPersonnes', () => {
  it('le bouton est reserve a operator et au-dessus', () => {
    expect(peutAjouterPersonnes(null)).toBe(false);
    expect(peutAjouterPersonnes('viewer')).toBe(false);
    expect(peutAjouterPersonnes('operator')).toBe(true);
    expect(peutAjouterPersonnes('admin')).toBe(true);
    expect(peutAjouterPersonnes('owner')).toBe(true);
  });
});
