import { isValidElement, type ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';

vi.mock('next-intl', () => ({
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

const { ChampConsigneOffres } = await import('./ChampConsigneOffres');

/** Cherche le `textarea` dans l'arbre d'éléments rendu par le composant (sans DOM) et rend son `onChange`. */
function trouverOnChange(noeud: ReactNode): ((evenement: unknown) => void) | null {
  if (!isValidElement(noeud)) return null;
  const props: unknown = noeud.props;
  if (typeof props !== 'object' || props === null) return null;
  if (noeud.type === 'textarea') {
    const gestionnaire: unknown = Reflect.get(props, 'onChange');
    return typeof gestionnaire === 'function' ? (e) => Reflect.apply(gestionnaire, undefined, [e]) : null;
  }
  const enfants: unknown = Reflect.get(props, 'children');
  const liste: unknown[] = Array.isArray(enfants) ? enfants : [enfants];
  for (const enfant of liste) {
    const trouve = isValidElement(enfant) ? trouverOnChange(enfant) : null;
    if (trouve) return trouve;
  }
  return null;
}

describe('ChampConsigneOffres', () => {
  it('affiche le libellé et l aide', () => {
    const html = renderToStaticMarkup(<ChampConsigneOffres valeur="" onChange={() => {}} />);
    expect(html).toContain('campagne.sources.drawer.consigne');
    expect(html).toContain('campagne.sources.drawer.consigneHint:min=200');
  });

  it('compte les caractères après trim, avec le minimum du coeur', () => {
    const html = renderToStaticMarkup(<ChampConsigneOffres valeur={'  abc  '} onChange={() => {}} />);
    expect(html).toContain('campagne.sources.drawer.consigneCount:n=3,min=200');
  });

  it('transmet la saisie à onChange', () => {
    const recus: string[] = [];
    const onChange = trouverOnChange(ChampConsigneOffres({ valeur: '', onChange: (v) => recus.push(v) }));
    expect(onChange).not.toBeNull();
    onChange?.({ target: { value: 'abc' } });
    expect(recus).toEqual(['abc']);
  });

  it('signale la source recopiée quand elle est connue', () => {
    const html = renderToStaticMarkup(
      <ChampConsigneOffres valeur="x" onChange={() => {}} copieeDe="Offres terrain" />,
    );
    expect(html).toContain('campagne.sources.drawer.consigneCopiee:source=Offres terrain');
    expect(renderToStaticMarkup(<ChampConsigneOffres valeur="x" onChange={() => {}} />)).not.toContain(
      'consigneCopiee',
    );
  });
});
