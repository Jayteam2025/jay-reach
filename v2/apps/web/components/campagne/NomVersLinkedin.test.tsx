import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { NomVersLinkedin } from './NomVersLinkedin';

const rendre = (url: string | null) => renderToStaticMarkup(<NomVersLinkedin nom="Camille Fictive" linkedinUrl={url} libelleLien="Profil" />);

describe('NomVersLinkedin', () => {
  it.each(['https://www.linkedin.com/in/fictif', 'http://www.linkedin.com/in/fictif'])('lien pour %s', (url) => {
    expect(rendre(url)).toContain(`href="${url}"`);
  });
  it.each(['javascript:alert(1)', 'data:text/html,x', '//evil.example', 'linkedin.com/in/fictif', '', null])(
    'aucun lien pour %s : le nom reste du texte',
    (url) => {
      const html = rendre(url);
      expect(html).not.toContain('<a ');
      expect(html).toContain('Camille Fictive');
    },
  );
});
