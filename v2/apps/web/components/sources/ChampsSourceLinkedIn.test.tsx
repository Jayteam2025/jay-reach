import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import fr from '@jay-reach/i18n/messages/fr.json';
import {
  TYPES_LINKEDIN_COLLECTES,
  configLinkedInChangementPoste,
  configLinkedInConcurrent,
  configLinkedInCreateur,
  configLinkedInMotsCles,
  configLinkedInPost,
} from '@jay-reach/core';
import {
  ChampsSourceLinkedIn,
  champsLinkedInValides,
  construireConfigLinkedIn,
  etatChampsLinkedInDepuisConfig,
  minCommerciauxInvalide,
  type EtatChampsLinkedIn,
  type TypeLinkedIn,
} from './ChampsSourceLinkedIn';

/**
 * Lot 4b, etape 2 : la source « posts d'un concurrent » est passee cote serveur.
 *
 * Elle a desormais les memes besoins qu'une source de post — qui garder, et quel persona juge —
 * parce que c'est le meme collecteur d'engageurs derriere. Et elle n'a plus de compte ni de
 * cadence : le serveur tient un seul compte LinkedIn, et les plafonds vivent dans les reglages.
 */
const VIDE: EtatChampsLinkedIn = {
  urlPost: '',
  garderCommente: false,
  garderReagi: false,
  personaId: '',
  pagesConcurrentes: '',
  profilsCreateurs: '',
  sujets: '',
  intitulesExclus: '',
  intitulesObligatoires: '',
  taillesCategories: [],
  minCommerciaux: '',
};

describe('source « posts d’un concurrent »', () => {
  const rempli: EtatChampsLinkedIn = {
    ...VIDE,
    pagesConcurrentes: 'https://www.linkedin.com/company/une-page/',
    garderReagi: true,
  };

  it('envoie les pages, qui garder et le persona — jamais de compte ni de cadence', () => {
    const config = construireConfigLinkedIn('linkedin_competitor_posts', { ...rempli, personaId: 'p1' });
    expect(config).toEqual({
      pagesConcurrentes: ['https://www.linkedin.com/company/une-page/'],
      garder: ['reagi'],
      personaId: 'p1',
    });
  });

  it('n’exige plus le compte LinkedIn, que le serveur tient lui-meme', () => {
    expect(champsLinkedInValides('linkedin_competitor_posts', rempli)).toBe(true);
  });

  // Sans « qui garder », la collecte ne saurait pas quoi lire : le serveur refuserait la source
  // apres coup, et l'operateur ne comprendrait pas pourquoi.
  it('exige au moins un type d’engagement', () => {
    expect(champsLinkedInValides('linkedin_competitor_posts', { ...rempli, garderReagi: false })).toBe(false);
  });

  it('exige une page', () => {
    expect(champsLinkedInValides('linkedin_competitor_posts', { ...rempli, pagesConcurrentes: '  ' })).toBe(false);
  });

  it('exige le persona des que la campagne en porte plusieurs', () => {
    expect(champsLinkedInValides('linkedin_competitor_posts', rempli, 2)).toBe(false);
    expect(champsLinkedInValides('linkedin_competitor_posts', { ...rempli, personaId: 'p1' }, 2)).toBe(true);
  });
});

describe('source « posts d’un créateur »', () => {
  const rempli: EtatChampsLinkedIn = {
    ...VIDE,
    profilsCreateurs: 'https://www.linkedin.com/in/une-personne/',
    garderReagi: true,
  };

  it('envoie les profils, qui garder et le persona — jamais de compte ni de cadence', () => {
    const config = construireConfigLinkedIn('linkedin_creator_posts', { ...rempli, personaId: 'p1' });
    expect(config).toEqual({
      profilsCreateurs: ['https://www.linkedin.com/in/une-personne/'],
      garder: ['reagi'],
      personaId: 'p1',
    });
  });

  it('n’exige pas le compte LinkedIn, que le serveur tient lui-même', () => {
    expect(champsLinkedInValides('linkedin_creator_posts', rempli)).toBe(true);
  });

  it('exige au moins un type d’engagement', () => {
    expect(champsLinkedInValides('linkedin_creator_posts', { ...rempli, garderReagi: false })).toBe(false);
  });

  it('exige un profil, et les pages concurrentes ne le remplacent pas', () => {
    expect(champsLinkedInValides('linkedin_creator_posts', { ...rempli, profilsCreateurs: '  ' })).toBe(false);
    expect(
      champsLinkedInValides('linkedin_creator_posts', { ...rempli, profilsCreateurs: '', pagesConcurrentes: 'x' }),
    ).toBe(false);
  });

  it('exige le persona dès que la campagne en porte plusieurs', () => {
    expect(champsLinkedInValides('linkedin_creator_posts', rempli, 2)).toBe(false);
    expect(champsLinkedInValides('linkedin_creator_posts', { ...rempli, personaId: 'p1' }, 2)).toBe(true);
  });

  it('se reconstitue depuis une config stockée (édition)', () => {
    const etat = etatChampsLinkedInDepuisConfig({
      profilsCreateurs: ['https://www.linkedin.com/in/une-personne/', 'https://www.linkedin.com/in/une-autre/'],
    });
    expect(etat.profilsCreateurs).toBe('https://www.linkedin.com/in/une-personne/, https://www.linkedin.com/in/une-autre/');
  });
});

describe('source « recherche par mot-clé »', () => {
  const rempli: EtatChampsLinkedIn = { ...VIDE, sujets: 'CRM commercial, pipe de vente' };

  it('envoie les mots-clés et le persona — jamais de compte ni de cadence', () => {
    expect(construireConfigLinkedIn('linkedin_keywords', { ...rempli, personaId: 'p1' })).toEqual({
      sujets: ['CRM commercial', 'pipe de vente'],
      personaId: 'p1',
    });
    expect(construireConfigLinkedIn('linkedin_keywords', rempli)).toEqual({ sujets: ['CRM commercial', 'pipe de vente'] });
  });

  it('n’exige plus le compte LinkedIn, que le serveur tient lui-même', () => {
    expect(champsLinkedInValides('linkedin_keywords', rempli)).toBe(true);
  });

  it('exige un mot-clé', () => {
    expect(champsLinkedInValides('linkedin_keywords', { ...rempli, sujets: ' , ' })).toBe(false);
  });

  it('exige le persona dès que la campagne en porte plusieurs', () => {
    expect(champsLinkedInValides('linkedin_keywords', rempli, 2)).toBe(false);
    expect(champsLinkedInValides('linkedin_keywords', { ...rempli, personaId: 'p1' }, 2)).toBe(true);
  });

  it('se reconstitue depuis une config stockée (édition)', () => {
    const etat = etatChampsLinkedInDepuisConfig({ sujets: ['CRM commercial', 'pipe de vente'], personaId: 'p1' });
    expect(etat.sujets).toBe('CRM commercial, pipe de vente');
    expect(etat.personaId).toBe('p1');
  });
});

describe('source « changement de poste »', () => {
  it('n’envoie aucun réglage : ni compte, ni cadence, ni ancienneté', () => {
    expect(construireConfigLinkedIn('linkedin_job_change', VIDE)).toEqual({});
    expect(construireConfigLinkedIn('linkedin_job_change', { ...VIDE, personaId: 'p1' })).toEqual({ personaId: 'p1' });
  });

  it('n’exige rien d’autre que le persona, dès que la campagne en porte plusieurs', () => {
    expect(champsLinkedInValides('linkedin_job_change', VIDE)).toBe(true);
    expect(champsLinkedInValides('linkedin_job_change', VIDE, 2)).toBe(false);
    expect(champsLinkedInValides('linkedin_job_change', { ...VIDE, personaId: 'p1' }, 2)).toBe(true);
  });

  it('se reconstitue depuis une config stockée (édition), les vestiges de l’extension ignorés', () => {
    const etat = etatChampsLinkedInDepuisConfig({ personaId: 'p1', compteId: 'ancien', profilsParJour: 40, depuisJours: 90 });
    expect(etat).toEqual({ ...VIDE, garderCommente: true, garderReagi: true, personaId: 'p1' });
  });
});

/**
 * Ce que l'operateur VOIT. Les textes viennent de `fr.json`, pas d'une chaine reinventee ici :
 * un test qui invente ses libelles ne dirait rien de l'ecran livre.
 */
describe('le formulaire rendu', () => {
  // Les libelles reels, lus sans cast : si une cle disparait de `fr.json`, c'est le typage qui
  // le dit ici, pas l'ecran en production.
  const d = fr.campagne.sources.drawer;
  const libelles = {
    postUrl: d.postUrl,
    keepPeople: d.keepPeople,
    commented: d.commented,
    reacted: d.reacted,
    postOneCampaign: d.postOneCampaign,
    competitorPages: d.competitorPages,
    competitorPagesHint: d.competitorPagesHint,
    creatorProfiles: d.creatorProfiles,
    creatorProfilesHint: d.creatorProfilesHint,
    topics: d.topics,
    topicsHint: d.topicsHint,
    jobChangeHint: d.jobChangeHint,
    persona: d.persona,
    personaChoisir: d.personaChoisir,
    excludedTitles: 'Intitulés à écarter',
    excludedTitlesHint: 'Aide exclus',
    requiredTitles: 'Intitulés obligatoires',
    requiredTitlesHint: 'Aide obligatoires',
  };
  const rendre = (providerId: TypeLinkedIn, personas: Array<{ id: string; nom: string }> = []) =>
    renderToStaticMarkup(
      <ChampsSourceLinkedIn
        providerId={providerId}
        etat={VIDE}
        onChange={() => undefined}
        disabled={false}
        libelles={libelles}
        personas={personas}
      />,
    );

  it('demande une ADRESSE de page, pas un nom d entreprise', () => {
    const html = rendre('linkedin_competitor_posts');
    expect(html).toContain('https://www.linkedin.com/company/');
    expect(html).toContain('linkedin.com/company/nom-du-concurrent');
  });

  it('demande une adresse de PROFIL pour un créateur, avec son champ à lui', () => {
    const html = rendre('linkedin_creator_posts');
    expect(html).toContain('name="profilsCreateurs"');
    expect(html).toContain('https://www.linkedin.com/in/');
    expect(html).toContain('linkedin.com/in/nom-du-createur');
    expect(html).not.toContain('name="pagesConcurrentes"');
    expect(html).not.toContain('name="compteId"');
    expect(html).toContain(libelles.keepPeople);
  });

  it('propose les memes choix d engagement que pour un post', () => {
    const html = rendre('linkedin_competitor_posts');
    expect(html).toContain(libelles.keepPeople);
    expect(html).toContain(libelles.commented);
    expect(html).toContain(libelles.reacted);
  });

  // Les deux champs morts : plus aucun ecran ne les montre pour cette source.
  it('ne montre plus ni compte LinkedIn ni cadence', () => {
    const html = rendre('linkedin_competitor_posts');
    expect(html).not.toContain('name="compteId"');
    expect(html).not.toContain('name="profilsParJour"');
  });

  it('demande le persona des que la campagne en porte plusieurs', () => {
    expect(rendre('linkedin_competitor_posts')).not.toContain('name="personaId"');
    const html = rendre('linkedin_competitor_posts', [
      { id: 'p1', nom: 'Directeur commercial' },
      { id: 'p2', nom: 'DRH' },
    ]);
    expect(html).toContain('name="personaId"');
    expect(html).toContain('Directeur commercial');
  });

  // Le libellé doit dire la vérité : cette source ne trouve personne, elle surveille des contacts
  // déjà connus. Le texte vient de fr.json, comme l'écran.
  it('le changement de poste dit qu’il surveille des contacts déjà connus, sans compte ni cadence, et ses seuls champs sont le filtre d’intitulé', () => {
    const html = rendre('linkedin_job_change');
    expect(html).toContain(libelles.jobChangeHint);
    expect(libelles.jobChangeHint).toContain('ne trouve personne de nouveau');
    expect(libelles.jobChangeHint).toContain('contacts que vous avez déjà');
    expect(html).not.toContain('name="compteId"');
    expect(html).not.toContain('name="profilsParJour"');
    expect(html).not.toContain('name="depuisJours"');
    expect(html).not.toContain(libelles.keepPeople);
    // Le filtre d'intitulé est le seul champ de cette source, et il y est volontairement
    // (issue #164) : c'est le NOUVEL intitulé qu'on juge, et un contact passé à « en recherche
    // d'opportunités » ne doit surtout pas être réveillé.
    expect(html).toContain('name="intitulesExclus"');
    expect(html).toContain('name="intitulesObligatoires"');
    expect(html).not.toContain('<input');
    const champs = html.match(/<textarea/g) ?? [];
    expect(champs).toHaveLength(2);
  });

  it('le changement de poste demande le persona dès que la campagne en porte plusieurs', () => {
    expect(rendre('linkedin_job_change')).not.toContain('name="personaId"');
    expect(rendre('linkedin_job_change', [{ id: 'p1', nom: 'Directeur commercial' }, { id: 'p2', nom: 'DRH' }])).toContain('name="personaId"');
  });

  it('la recherche par mot-clé demande ses mots-clés, avec leur aide, sans compte ni cadence', () => {
    const html = rendre('linkedin_keywords');
    expect(html).toContain('name="sujets"');
    expect(html).toContain(libelles.topicsHint);
    expect(html).not.toContain('name="compteId"');
    expect(html).not.toContain('name="profilsParJour"');
    // Aucune lecture de post : ni « qui garder », qui n'a de sens que pour les engageurs.
    expect(html).not.toContain(libelles.keepPeople);
  });

  it('la recherche par mot-clé demande le persona dès que la campagne en porte plusieurs', () => {
    expect(rendre('linkedin_keywords')).not.toContain('name="personaId"');
    expect(rendre('linkedin_keywords', [{ id: 'p1', nom: 'Directeur commercial' }, { id: 'p2', nom: 'DRH' }])).toContain('name="personaId"');
  });
});

/**
 * Le bouton « Collecter maintenant » et le bandeau « collecte a venir » se decident sur UNE
 * question : le serveur collecte-t-il ce type ? Elle etait codee sur `linkedin_post_engagers`
 * seul, ce qui privait la source « posts d'un concurrent » de tout moyen de lancer un passage,
 * et lui affichait « la lecture demarrera des que le canal sera actif » alors qu'il l'est.
 */
describe('les types collectes par le serveur', () => {
  it('sont les cinq types LinkedIn : les trois sources d’engageurs, la recherche par mot-clé et le changement de poste', () => {
    expect(TYPES_LINKEDIN_COLLECTES.includes('linkedin_post_engagers')).toBe(true);
    expect(TYPES_LINKEDIN_COLLECTES.includes('linkedin_competitor_posts')).toBe(true);
    expect(TYPES_LINKEDIN_COLLECTES.includes('linkedin_creator_posts')).toBe(true);
    expect(TYPES_LINKEDIN_COLLECTES.includes('linkedin_keywords')).toBe(true);
    expect(TYPES_LINKEDIN_COLLECTES.includes('linkedin_job_change')).toBe(true);
    expect(TYPES_LINKEDIN_COLLECTES).toHaveLength(5);
  });

  // Le lien qui compte : l'ecran de saisie et l'ecran de collecte doivent repondre la MEME chose.
  // Les cinq types etant collectes par le serveur, aucun ne demande plus de compte LinkedIn :
  // chacun est valide des que ses champs propres sont remplis.
  it('aucun type ne demande plus de compte : valide des que ses champs propres sont remplis', () => {
    for (const type of ['linkedin_post_engagers', 'linkedin_competitor_posts', 'linkedin_creator_posts', 'linkedin_keywords', 'linkedin_job_change'] as const) {
      expect(TYPES_LINKEDIN_COLLECTES.includes(type)).toBe(true);
      expect(champsLinkedInValides(type, { ...VIDE, urlPost: 'x', pagesConcurrentes: 'x', profilsCreateurs: 'x', sujets: 'x', garderReagi: true })).toBe(true);
    }
  });
});

describe('réglage « taille d’entreprise »', () => {
  const TYPES: TypeLinkedIn[] = [
    'linkedin_post_engagers',
    'linkedin_competitor_posts',
    'linkedin_creator_posts',
    'linkedin_keywords',
    'linkedin_job_change',
  ];
  const rempli: EtatChampsLinkedIn = {
    ...VIDE,
    urlPost: 'https://www.linkedin.com/posts/une-personne_un-post-activity-1234567890-abcd',
    pagesConcurrentes: 'https://www.linkedin.com/company/une-page/',
    profilsCreateurs: 'https://www.linkedin.com/in/une-personne/',
    sujets: 'CRM commercial',
    garderReagi: true,
  };

  it('rien de coché et minimum vide : pas de clé taille', () => {
    for (const type of TYPES) expect('taille' in construireConfigLinkedIn(type, rempli)).toBe(false);
  });

  it('émet les catégories cochées et le minimum', () => {
    const config = construireConfigLinkedIn('linkedin_keywords', {
      ...rempli,
      taillesCategories: ['pme', 'eti'],
      minCommerciaux: '3',
    });
    expect(config.taille).toEqual({ categories: ['pme', 'eti'], minCommerciaux: 3 });
  });

  it('les quatre catégories cochées et minimum vide : pas de réglage', () => {
    const config = construireConfigLinkedIn('linkedin_job_change', {
      ...rempli,
      taillesCategories: ['tpe', 'pme', 'eti', 'grand_compte'],
    });
    expect('taille' in config).toBe(false);
  });

  it('un minimum vide, zéro ou non entier vaut « aucun minimum »', () => {
    for (const saisie of ['', '  ', '0', '-2', '2.5', 'abc']) {
      const config = construireConfigLinkedIn('linkedin_keywords', { ...rempli, taillesCategories: ['pme'], minCommerciaux: saisie });
      expect(config.taille).toEqual({ categories: ['pme'] });
    }
    expect('taille' in construireConfigLinkedIn('linkedin_keywords', { ...rempli, minCommerciaux: '0' })).toBe(false);
  });

  it('un minimum seul suffit, et les catégories sortent dans l’ordre canonique', () => {
    expect(construireConfigLinkedIn('linkedin_keywords', { ...rempli, minCommerciaux: '5' }).taille).toEqual({ minCommerciaux: 5 });
    const config = construireConfigLinkedIn('linkedin_keywords', { ...rempli, taillesCategories: ['eti', 'tpe'] });
    expect(config.taille).toEqual({ categories: ['tpe', 'eti'] });
  });

  it('la config produite passe le schéma de chaque type LinkedIn', () => {
    const schemas = {
      linkedin_post_engagers: configLinkedInPost,
      linkedin_competitor_posts: configLinkedInConcurrent,
      linkedin_creator_posts: configLinkedInCreateur,
      linkedin_keywords: configLinkedInMotsCles,
      linkedin_job_change: configLinkedInChangementPoste,
    };
    for (const type of TYPES) {
      const config = construireConfigLinkedIn(type, { ...rempli, taillesCategories: ['pme', 'eti'], minCommerciaux: '3' });
      expect(schemas[type].safeParse(config).success).toBe(true);
    }
  });

  it('relire une config existante pré-remplit les cases et le nombre', () => {
    const etat = etatChampsLinkedInDepuisConfig({ taille: { categories: ['pme', 'eti'], minCommerciaux: 3 } });
    expect(etat.taillesCategories).toEqual(['pme', 'eti']);
    expect(etat.minCommerciaux).toBe('3');
    const sans = etatChampsLinkedInDepuisConfig({ sujets: ['x'] });
    expect(sans.taillesCategories).toEqual([]);
    expect(sans.minCommerciaux).toBe('');
  });

  it('le formulaire rendu montre quatre cases, le champ nombre étiqueté et son aide reliée', () => {
    const d = fr.campagne.sources.drawer;
    const html = renderToStaticMarkup(
      <ChampsSourceLinkedIn
        providerId="linkedin_keywords"
        etat={{ ...VIDE, taillesCategories: ['pme'], minCommerciaux: '4' }}
        onChange={() => undefined}
        libelles={{
          postUrl: d.postUrl,
          keepPeople: d.keepPeople,
          commented: d.commented,
          reacted: d.reacted,
          postOneCampaign: d.postOneCampaign,
          competitorPages: d.competitorPages,
          competitorPagesHint: d.competitorPagesHint,
          creatorProfiles: d.creatorProfiles,
          creatorProfilesHint: d.creatorProfilesHint,
          topics: d.topics,
          topicsHint: d.topicsHint,
          jobChangeHint: d.jobChangeHint,
          excludedTitles: d.excludedTitles,
          excludedTitlesHint: d.excludedTitlesHint,
          requiredTitles: d.requiredTitles,
          requiredTitlesHint: d.requiredTitlesHint,
          taille: {
            titre: d.sizeTitle,
            categories: { tpe: d.sizeTpe, pme: d.sizePme, eti: d.sizeEti, grand_compte: d.sizeGrandCompte },
            minCommerciaux: d.sizeMinSales,
            minCommerciauxInvalide: d.sizeMinSalesInvalid,
            aide: d.sizeHint,
          },
        }}
      />,
    );
    expect((html.match(/role="checkbox"/g) ?? []).length).toBe(4);
    expect(html).toContain('Grand compte');
    expect(html).toContain(d.sizeMinSales);
    expect(html).toContain('value="4"');
    expect(html).toContain('aria-describedby="linkedin-taille-aide"');
    expect(html).toContain('id="linkedin-taille-aide"');
    expect(html).toContain(d.sizeHint);
  });

  it('un minimum invalide est signalé, lié au champ ; un minimum valide ou vide ne l’est pas', () => {
    for (const saisie of ['2,5', '-3', 'abc', '1.5', '99999999999999999999', '100001']) expect(minCommerciauxInvalide(saisie)).toBe(true);
    for (const saisie of ['', '  ', '0', '4', '100000']) expect(minCommerciauxInvalide(saisie)).toBe(false);
    const d = fr.campagne.sources.drawer;
    const rendre = (minCommerciaux: string) =>
      renderToStaticMarkup(
        <ChampsSourceLinkedIn
          providerId="linkedin_keywords"
          etat={{ ...VIDE, minCommerciaux }}
          onChange={() => undefined}
          libelles={{
            postUrl: '', keepPeople: '', commented: '', reacted: '', postOneCampaign: '', competitorPages: '', competitorPagesHint: '',
            creatorProfiles: '', creatorProfilesHint: '', topics: '', topicsHint: '', jobChangeHint: '', excludedTitles: '',
            excludedTitlesHint: '', requiredTitles: '', requiredTitlesHint: '',
            taille: {
              titre: d.sizeTitle,
              categories: { tpe: d.sizeTpe, pme: d.sizePme, eti: d.sizeEti, grand_compte: d.sizeGrandCompte },
              minCommerciaux: d.sizeMinSales,
              minCommerciauxInvalide: d.sizeMinSalesInvalid,
              aide: d.sizeHint,
            },
          }}
        />,
      );
    const html = rendre('2,5');
    expect(html).toContain('role="alert"');
    expect(html).toContain(d.sizeMinSalesInvalid);
    expect(html).toContain('aria-invalid="true"');
    expect(html).toContain('aria-describedby="linkedin-taille-aide linkedin-taille-erreur"');
    expect(rendre('4')).not.toContain('role="alert"');
  });
});
