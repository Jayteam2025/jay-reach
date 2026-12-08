import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import { VariablesDeListe, type EtapeAModifier } from './TiroirEtape';

const LIBELLES = {
  listVariables: 'Colonnes de la liste importée',
  listVariablesEmpty:
    'Une campagne alimentée par un fichier importé offre aussi ses colonnes : {{liste_nom_de_la_colonne}}.',
};

/**
 * Tâche 29, partie A point 3 : `VariablesDeListe` est la partie pure du
 * tiroir d'étape (même extraction que `PiedTiroirRelecture`, `TiroirRelecture.tsx`
 * — le tiroir complet dépend de `useRouter`/`useTranslations`, non testable par
 * `renderToStaticMarkup`).
 */
describe('VariablesDeListe', () => {
  it('avec des colonnes : une ligne d’aide puis une puce par colonne', () => {
    const html = renderToStaticMarkup(
      <VariablesDeListe
        variablesListe={['liste_poste', 'liste_ville']}
        onInserer={vi.fn()}
        libelles={LIBELLES}
      />,
    );
    expect(html).toContain('Colonnes de la liste importée');
    expect(html).toContain('{{liste_poste}}');
    expect(html).toContain('{{liste_ville}}');
    expect(html).not.toContain('Une campagne alimentée');
  });

  it('sans colonne : une seule ligne d’aide, pas de puce', () => {
    const html = renderToStaticMarkup(
      <VariablesDeListe variablesListe={[]} onInserer={vi.fn()} libelles={LIBELLES} />,
    );
    expect(html).toContain('Une campagne alimentée par un fichier importé offre aussi ses colonnes');
    expect(html).toContain('{{liste_nom_de_la_colonne}}');
    expect(html).not.toContain('jr-puce variable');
  });
});

// Les puces de variables : ce que le tiroir propose doit être ce que l'enregistrement accepte.
describe('TiroirEtape : variables proposées', () => {
  const PROPS = {
    campagneId: 'camp-1',
    etape: null,
    apercu: null,
    variablesListe: [],
  } as const;

  async function rendre(nature: 'signal' | 'list', aSourceDePost: boolean): Promise<string> {
    vi.resetModules();
    vi.doMock('next-intl', () => ({ useTranslations: () => (cle: string) => cle }));
    vi.doMock('next/navigation', () => ({ useRouter: () => ({ push: vi.fn() }) }));
    vi.doMock('../../app/actions/step-message', () => ({
      actionEnregistrerEtape: vi.fn(),
      actionEnvoyerTest: vi.fn(),
      actionSupprimerEtape: vi.fn(),
    }));
    const { TiroirEtape } = await import('./TiroirEtape');
    return renderToStaticMarkup(<TiroirEtape {...PROPS} nature={nature} aSourceDePost={aSourceDePost} />);
  }

  it('campagne de liste : aucune variable de signal ni de post, mais le contexte de la liste', async () => {
    const html = await rendre('list', true);
    expect(html).toContain('{{contexte}}');
    expect(html).toContain('{{prenom}}');
    for (const interdite of ['signal_titre', 'signal_date', 'lien_offre', 'post_auteur']) {
      expect(html).not.toContain(`{{${interdite}}}`);
    }
  });

  it('campagne de signal sans source de post : les variables de signal, pas celles du post', async () => {
    const html = await rendre('signal', false);
    expect(html).toContain('{{signal_titre}}');
    expect(html).not.toContain('{{post_sujet}}');
    expect(html).not.toContain('{{post_auteur}}');
  });

  it('campagne de signal avec une source de post : les quatre variables du post', async () => {
    const html = await rendre('signal', true);
    for (const v of ['post_auteur', 'post_sujet', 'post_url', 'post_date']) expect(html).toContain(`{{${v}}}`);
  });
});

// « Voir un exemple » : le bloc suit le texte en cours, et n'existe pas sans accroche ni pour une invitation.
describe('TiroirEtape : exemple d’accroche', () => {
  async function rendre(canal: EtapeAModifier['canal'], corps: string): Promise<string> {
    vi.resetModules();
    vi.doMock('next-intl', () => ({ useTranslations: () => (cle: string) => cle }));
    vi.doMock('next/navigation', () => ({ useRouter: () => ({ push: vi.fn() }) }));
    vi.doMock('../../app/actions/step-message', () => ({
      actionEnregistrerEtape: vi.fn(),
      actionEnvoyerTest: vi.fn(),
      actionSupprimerEtape: vi.fn(),
    }));
    vi.doMock('../../app/actions/accroche-exemple', () => ({ actionVoirExempleAccroche: vi.fn() }));
    const { TiroirEtape } = await import('./TiroirEtape');
    const etape: EtapeAModifier = {
      id: 'etape-1',
      position: 1,
      titre: 'Premier message',
      canal,
      sujet: '',
      corps,
      delaiHeures: 0,
      passes: 0,
      repondusTotal: 0,
    };
    return renderToStaticMarkup(
      <TiroirEtape campagneId="camp-1" etape={etape} apercu={null} variablesListe={[]} nature="signal" aSourceDePost />,
    );
  }

  it('message LinkedIn avec {{accroche_ia}} : le bloc est là', async () => {
    expect(await rendre('linkedin_message', 'Bonjour {{prenom}},\n{{accroche_ia}}')).toContain('data-testid="exemple-accroche"');
  });

  it('email avec {{ accroche_ia }} espacée : le bloc est là', async () => {
    expect(await rendre('email', '{{ accroche_ia }}\nSuite')).toContain('data-testid="exemple-accroche"');
  });

  it('sans la variable : pas de bloc', async () => {
    expect(await rendre('linkedin_message', 'Bonjour {{prenom}}')).not.toContain('exemple-accroche');
  });

  it('invitation : pas de bloc, même si un corps ancien contient la variable', async () => {
    expect(await rendre('linkedin_invite', '{{accroche_ia}}')).not.toContain('exemple-accroche');
  });
});

describe('TiroirEtape : suppression bloquée (#219)', () => {
  async function rendre(suppressionBloquee: boolean | undefined): Promise<string> {
    vi.resetModules();
    vi.doMock('next-intl', () => ({ useTranslations: () => (cle: string) => cle }));
    vi.doMock('next/navigation', () => ({ useRouter: () => ({ push: vi.fn() }) }));
    vi.doMock('../../app/actions/step-message', () => ({
      actionEnregistrerEtape: vi.fn(),
      actionEnvoyerTest: vi.fn(),
      actionSupprimerEtape: vi.fn(),
    }));
    vi.doMock('../../app/actions/accroche-exemple', () => ({ actionVoirExempleAccroche: vi.fn() }));
    const { TiroirEtape } = await import('./TiroirEtape');
    const etape: EtapeAModifier = {
      id: 'etape-1',
      position: 1,
      titre: 'Invitation',
      canal: 'linkedin_invite',
      sujet: '',
      corps: '',
      delaiHeures: 0,
      passes: 0,
      repondusTotal: 0,
    };
    return renderToStaticMarkup(
      <TiroirEtape
        campagneId="camp-1"
        etape={etape}
        apercu={null}
        variablesListe={[]}
        nature="signal"
        aSourceDePost={false}
        suppressionBloquee={suppressionBloquee}
      />,
    );
  }

  /** Le bouton « Supprimer l'étape » : celui qui porte le libellé `drawer.delete`. */
  function boutonSupprimer(html: string): string {
    const m = html.match(/<button[^>]*>drawer\.delete<\/button>/);
    if (!m) throw new Error('bouton de suppression introuvable');
    return m[0];
  }

  it('bloquée : bouton désactivé, relié à la note qui dit pourquoi', async () => {
    const html = await rendre(true);
    const bouton = boutonSupprimer(html);
    expect(bouton).toContain('disabled');
    expect(bouton).toContain('aria-describedby="jr-tiroir-suppression-bloquee"');
    expect(html).toContain('id="jr-tiroir-suppression-bloquee"');
    expect(html).toContain('drawer.deleteInviteBlocked');
  });

  it('non bloquée (prop absente) : bouton actif, pas de note', async () => {
    const html = await rendre(undefined);
    expect(boutonSupprimer(html)).not.toContain('disabled');
    expect(html).not.toContain('drawer.deleteInviteBlocked');
  });
});
