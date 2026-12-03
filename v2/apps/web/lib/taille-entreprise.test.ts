import { describe, expect, it } from 'vitest';
import type { FicheTaille } from '@jay-reach/core';
import { decrireTaille } from './taille-entreprise';

const mesuree: FicheTaille = {
  entreprise: { nom: 'Atelier Exemple', urlLinkedIn: null },
  statut: 'mesuree',
  categorie: 'pme',
  tranche: { min: 51, max: 200 },
  commerciaux: 33,
  mesureeLe: '2026-12-02T10:00:00.000Z',
  motif: null,
};

describe('decrireTaille', () => {
  it('montre catégorie, tranche, commerciaux et date', () => {
    const d = decrireTaille(mesuree);
    expect(d).toMatchObject({ inconnue: false, categorie: 'pme', tranche: { min: 51, max: 200, ouverte: false }, commerciaux: 33 });
    expect(d.mesureeLe?.toISOString()).toBe('2026-12-02T10:00:00.000Z');
  });

  it('commerciaux mesuré à 0 : gardé (0 est une mesure, pas une absence)', () => {
    expect(decrireTaille({ ...mesuree, commerciaux: 0 }).commerciaux).toBe(0);
  });

  it('adresse d’entreprise dangereuse : pas de lien', () => {
    const avec = (urlLinkedIn: string) => decrireTaille({ ...mesuree, entreprise: { nom: 'X', urlLinkedIn } }).urlEntreprise;
    expect(avec('javascript:alert(1)')).toBeNull();
    expect(avec('http://evil.example')).toBeNull();
    expect(avec('https://www.linkedin.com/company/exemple')).toBe('https://www.linkedin.com/company/exemple');
  });

  it('commerciaux nul : pas de ligne Ventes, jamais 0', () => {
    expect(decrireTaille({ ...mesuree, commerciaux: null }).commerciaux).toBeNull();
  });

  it('max nul : tranche ouverte « et plus »', () => {
    expect(decrireTaille({ ...mesuree, tranche: { min: 10001, max: null }, categorie: 'grand_compte' }).tranche).toEqual({ min: 10001, max: null, ouverte: true });
  });

  it('comptage illisible sans tranche : la note « non mesuré » s’affiche aussi', () => {
    const d = decrireTaille({ ...mesuree, tranche: null, categorie: null, commerciaux: null, motif: 'comptage_illisible' });
    expect(d.tranche).toBeNull();
    expect(d.commerciauxNonMesures).toBe(true);
  });

  it('comptage illisible : tranche gardée, note « non mesuré », pas de Ventes', () => {
    const d = decrireTaille({ ...mesuree, commerciaux: null, motif: 'comptage_illisible' });
    expect(d).toMatchObject({ commerciaux: null, commerciauxNonMesures: true, motif: 'comptage_illisible' });
    expect(d.tranche).not.toBeNull();
  });

  it('taille inconnue : aucune donnée de taille, motif lisible seulement s’il est connu', () => {
    const inconnue: FicheTaille = { ...mesuree, statut: 'inconnue', categorie: null, tranche: null, commerciaux: null, mesureeLe: null, motif: 'entreprise_sans_page' };
    expect(decrireTaille(inconnue)).toMatchObject({ inconnue: true, categorie: null, tranche: null, commerciaux: null, motif: 'entreprise_sans_page', mesureeLe: null });
    expect(decrireTaille({ ...inconnue, motif: 'quelque chose d’interne' }).motif).toBeNull();
  });

  it('date illisible ou absente : pas de ligne « relevé le »', () => {
    expect(decrireTaille({ ...mesuree, mesureeLe: 'pas une date' }).mesureeLe).toBeNull();
    expect(decrireTaille({ ...mesuree, mesureeLe: null }).mesureeLe).toBeNull();
  });
});
