import { describe, expect, it } from 'vitest';
import { parseCsv } from '@jay-reach/core/import/parse.js';
import { suggestMapping } from '@jay-reach/core/import/mapping.js';
import { adresseCourte, eclaterCollage, fauteProfil, leadsDesProfils, leadsDuCsv, mappageTiroir } from './ajout-personnes';

describe('fauteProfil', () => {
  it('accepte un profil, avec ou sans protocole, et le vide', () => {
    expect(fauteProfil('')).toBeNull();
    expect(fauteProfil('linkedin.com/in/camille-exemple')).toBeNull();
    expect(fauteProfil('https://www.linkedin.com/in/camille-exemple/')).toBeNull();
    expect(fauteProfil('https://fr.linkedin.com/in/camille-exemple')).toBeNull();
  });
  it("distingue une page d'entreprise d'une autre adresse", () => {
    expect(fauteProfil('linkedin.com/company/societe-temoin')).toBe('entreprise');
    expect(fauteProfil('https://exemple.test/in/x')).toBe('pas_un_profil');
    expect(fauteProfil('camille')).toBe('pas_un_profil');
  });
});

describe('eclaterCollage', () => {
  it('une ligne par personne, le post rangé dans sa colonne', () => {
    const texte = 'linkedin.com/in/a-exemple\thttps://www.linkedin.com/posts/x_y-activity-1\n\nlinkedin.com/in/b-exemple\r\nhttps://www.linkedin.com/feed/update/urn:li:activity:2 linkedin.com/in/c-exemple';
    expect(eclaterCollage(texte)).toEqual([
      { profil: 'linkedin.com/in/a-exemple', post: 'https://www.linkedin.com/posts/x_y-activity-1' },
      { profil: 'linkedin.com/in/b-exemple', post: '' },
      { profil: 'linkedin.com/in/c-exemple', post: 'https://www.linkedin.com/feed/update/urn:li:activity:2' },
    ]);
  });
});

describe('eclaterCollage : la regle du post est celle du serveur', () => {
  it("un lien d'article (pulse) ou d'un autre domaine n'est pas rangé comme post", () => {
    expect(eclaterCollage('linkedin.com/in/a-exemple https://www.linkedin.com/pulse/un-article-x')[0]?.post).toBe('');
    expect(eclaterCollage('linkedin.com/in/a-exemple https://exemple.test/posts/x')[0]?.post).toBe('');
  });
});

describe('leadsDesProfils', () => {
  it('ignore les lignes sans profil et rogne les espaces', () => {
    expect(leadsDesProfils([{ profil: ' linkedin.com/in/a ', post: '' }, { profil: '', post: 'linkedin.com/posts/x' }, { profil: 'linkedin.com/in/b', post: ' p ' }])).toEqual([
      { linkedinUrl: 'linkedin.com/in/a' },
      { linkedinUrl: 'linkedin.com/in/b', postUrl: 'p' },
    ]);
  });
});

describe('leadsDuCsv', () => {
  it('ne garde que les champs du tiroir et compte les lignes sans identité', () => {
    const parsed = parseCsv('Prenom;Email;Telephone;LinkedIn;URL du post\nAna;ana@exemple.test;0600;;\nBob;;;linkedin.com/in/bob-exemple;linkedin.com/posts/z\nSans;;0700;;\n');
    const mapping = mappageTiroir(suggestMapping(parsed.headers));
    expect(Object.values(mapping)).not.toContain('phone');
    expect(leadsDuCsv(parsed, mapping)).toEqual({
      leads: [
        { prenom: 'Ana', email: 'ana@exemple.test' },
        { prenom: 'Bob', linkedinUrl: 'linkedin.com/in/bob-exemple', postUrl: 'linkedin.com/posts/z' },
      ],
      sansIdentite: 1,
    });
  });
});

describe('adresseCourte', () => {
  it('retire protocole, www et barre finale', () => {
    expect(adresseCourte('https://www.linkedin.com/in/a-exemple/')).toBe('linkedin.com/in/a-exemple');
    expect(adresseCourte('ana@exemple.test')).toBe('ana@exemple.test');
  });
});
