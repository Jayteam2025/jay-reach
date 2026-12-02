import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import type { FicheTaille } from '@jay-reach/core';

vi.mock('next-intl', () => ({
  useLocale: () => 'fr-FR',
  useTranslations:
    (namespace: string) =>
    (cle: string, valeurs?: Record<string, string | number>) => {
      const suffixe = valeurs ? Object.entries(valeurs).map(([k, v]) => `${k}=${v}`).join(',') : '';
      return suffixe ? `${namespace}.${cle}:${suffixe}` : `${namespace}.${cle}`;
    },
}));

const { SectionEntreprise } = await import('./SectionEntreprise');

const mesuree: FicheTaille = {
  entreprise: { nom: 'Atelier Exemple', urlLinkedIn: 'https://www.linkedin.com/company/exemple' },
  statut: 'mesuree',
  categorie: 'pme',
  tranche: { min: 51, max: 200 },
  commerciaux: 33,
  mesureeLe: '2026-12-02T10:00:00.000Z',
  motif: null,
};
const rendre = (taille: FicheTaille | null) => renderToStaticMarkup(<SectionEntreprise taille={taille} fuseau="Europe/Paris" />);

describe('SectionEntreprise', () => {
  it('rien sans taille', () => {
    expect(rendre(null)).toBe('');
  });

  it('montre nom en lien sûr, catégorie, tranche, commerciaux et date', () => {
    const html = rendre(mesuree);
    expect(html).toContain('href="https://www.linkedin.com/company/exemple"');
    expect(html).toContain('target="_blank"');
    expect(html).toContain('rel="noopener noreferrer"');
    expect(html).toContain('Atelier Exemple');
    expect(html).toContain('company.category.pme');
    expect(html).toContain('company.range:min=51,max=200');
    expect(html).toContain('company.salesValue:n=33');
    expect(html).toContain('company.measuredOn:date=02/12/2026');
  });

  it('commerciaux nul : aucune ligne Ventes, jamais 0 ni null', () => {
    const html = rendre({ ...mesuree, commerciaux: null });
    expect(html).not.toContain('company.sales');
    expect(html).not.toMatch(/>0<|null/);
  });

  it('commerciaux mesuré à 0 : ligne « 0 en Ventes » affichée', () => {
    expect(rendre({ ...mesuree, commerciaux: 0 })).toContain('company.salesValue:n=0');
  });

  it('adresse dangereuse ou non LinkedIn : nom en texte simple, aucun lien', () => {
    for (const u of ['javascript:alert(1)', 'http://evil.example']) {
      const html = rendre({ ...mesuree, entreprise: { nom: 'Atelier Exemple', urlLinkedIn: u } });
      expect(html).toContain('Atelier Exemple');
      expect(html).not.toContain('<a ');
    }
  });

  it('max nul : libellé « et plus »', () => {
    const html = rendre({ ...mesuree, tranche: { min: 10001, max: null }, categorie: 'grand_compte' });
    expect(html).toContain('company.rangeOpen:min=10001');
    expect(html).not.toContain('company.range:');
  });

  it('comptage illisible : tranche, pas de Ventes, note non mesuré', () => {
    const html = rendre({ ...mesuree, commerciaux: null, motif: 'comptage_illisible' });
    expect(html).toContain('company.range:min=51,max=200');
    expect(html).toContain('company.reason.comptage_illisible');
    expect(html).not.toContain('company.sales');
  });

  it('taille inconnue sans entreprise : « Taille inconnue » + motif, ni lien ni tranche', () => {
    const html = rendre({ entreprise: null, statut: 'inconnue', categorie: null, tranche: null, commerciaux: null, mesureeLe: null, motif: 'sans_poste_en_cours' });
    expect(html).toContain('company.unknown');
    expect(html).toContain('company.reason.sans_poste_en_cours');
    expect(html).not.toContain('<a ');
    expect(html).not.toContain('company.range');
    expect(html).not.toContain('company.name');
  });

  it('entreprise sans page LinkedIn : nom en texte simple', () => {
    const html = rendre({ ...mesuree, entreprise: { nom: 'Atelier Exemple', urlLinkedIn: null } });
    expect(html).toContain('Atelier Exemple');
    expect(html).not.toContain('<a ');
  });
});
