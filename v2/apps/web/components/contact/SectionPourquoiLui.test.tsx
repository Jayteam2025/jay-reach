import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import type { FicheAccroche } from '@jay-reach/core';

/** Faux `next-intl` : rend namespace, clé et valeurs, pour lire quelle traduction a été demandée. */
vi.mock('next-intl', () => ({
  useLocale: () => 'fr-FR',
  useTranslations:
    (namespace: string) =>
    (cle: string, valeurs?: Record<string, string | number>) => {
      const suffixe = valeurs
        ? Object.entries(valeurs)
            .map(([k, v]) => `${k}=${v}`)
            .join(',')
        : '';
      return suffixe ? `${namespace}.${cle}:${suffixe}` : `${namespace}.${cle}`;
    },
}));

const { SectionPourquoiLui } = await import('./SectionPourquoiLui');

function accroche(surcharge: Partial<FicheAccroche> = {}): FicheAccroche {
  return { statut: 'written', angle: 'titre', texte: 'Votre nouveau poste de directrice commerciale m’a interpellé.', motif: null, ...surcharge };
}

function rendre(a: FicheAccroche | null): string {
  return renderToStaticMarkup(<SectionPourquoiLui pourquoi={null} score={null} accroche={a} fuseau="Europe/Paris" />);
}

describe('SectionPourquoiLui : accroche IA', () => {
  it('affiche l’accroche et son angle traduit, jamais le code', () => {
    const html = rendre(accroche());
    expect(html).toContain('Votre nouveau poste de directrice commerciale');
    expect(html).toContain('campagne.fiche.opener.angle:angle=reglages.ton.angles.titre');
    expect(html).not.toContain('angle=titre');
  });

  it('affiche l’écriture en cours', () => {
    const html = rendre(accroche({ statut: 'pending', angle: null, texte: null }));
    expect(html).toContain('campagne.fiche.opener.pending');
  });

  it('affiche le motif traduit d’une garde rejetée', () => {
    const html = rendre(accroche({ statut: 'guard_failed', angle: null, texte: null, motif: 'nom_propre' }));
    expect(html).toContain('campagne.fiche.opener.reasons.nom_propre');
    expect(html).not.toContain('>nom_propre<');
  });

  it('affiche le motif libre du modèle sous un libellé traduit quand il refuse', () => {
    const html = rendre(accroche({ statut: 'refused', angle: null, texte: null, motif: 'Aucun fait exploitable sur cette personne.' }));
    expect(html).toContain('campagne.fiche.opener.refused');
    expect(html).toContain('Aucun fait exploitable sur cette personne.');
  });

  it('un code de motif inconnu s’affiche sous un libellé générique', () => {
    const html = rendre(accroche({ statut: 'failed', angle: null, texte: null, motif: 'code_inconnu_xyz' }));
    expect(html).toContain('campagne.fiche.opener.unknownReason');
    expect(html).not.toContain('code_inconnu_xyz');
  });

  it('aucune ligne : rien', () => {
    expect(rendre(null)).not.toContain('accroche-ia');
  });
});
