import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import type { ApercuEnvoi } from '@jay-reach/core';
import { PiedTiroirRelecture, TiroirRelecture, type TiroirRelectureLibelles } from './TiroirRelecture';

vi.mock('next/navigation', () => ({ useRouter: () => ({ push: vi.fn() }) }));
vi.mock('next-intl', () => ({ useTranslations: () => (cle: string) => cle }));
vi.mock('../../app/actions/approvals', () => ({ setActionApproval: vi.fn() }));
vi.mock('../../app/actions/file-du-jour', () => ({ actionEcarterDuneCampagne: vi.fn(), actionRetoucherEnvoi: vi.fn() }));

const LIBELLES = {
  ecarter: 'Écarter',
  envoyerTelQuel: 'Envoyer tel quel',
  annuler: 'Annuler',
  enregistrer: 'Enregistrer',
  enregistrerEtEnvoyer: 'Enregistrer et envoyer',
};

const PIED = {
  dejaTraite: null,
  pending: false,
  peutEcarter: true,
  aApprouver: false,
  enEdition: false,
  libelles: LIBELLES,
  onEcarter: vi.fn(),
  onEnvoyerTelQuel: vi.fn(),
  onAnnuler: vi.fn(),
  onEnregistrer: vi.fn(),
  onEnregistrerEtEnvoyer: vi.fn(),
};

const LIBELLES_TIROIR: TiroirRelectureLibelles = {
  titre: 'Relire avant envoi',
  fermer: 'Fermer',
  emailTitre: 'Message LinkedIn tel qu’il partira',
  heureLibelle: '09:40',
  statut: 'À relire',
  statutTon: 'attention',
  score: null,
  sousTitre: 'Claire Moreau',
  pourquoi: null,
  pourquoiTitre: 'Pourquoi ce contact',
  etape: 'étape 2 · Message',
  avertissementVariables: null,
  aide: 'Aide.',
  ecarter: 'Écarter',
  modifierLeTexte: 'Modifier le texte',
  envoyerTelQuel: 'Envoyer tel quel',
  dejaTraite: null,
  modifiePour: 'Modifié pour Claire seulement',
  mentionOrigine: null,
  longueurMax: 8000,
  libelleTexte: 'Texte du message',
  annuler: 'Annuler',
  enregistrer: 'Enregistrer',
  enregistrerEtEnvoyer: 'Enregistrer et envoyer',
  revenirAuModele: 'Revenir au texte du modèle',
  texteEnregistre: 'Texte enregistré : c’est lui qui partira.',
  texteModifie: 'Texte modifié',
  blocageAccroche: false,
};

const APERCU: ApercuEnvoi = {
  objet: '',
  corps: 'Bonjour Claire, un café ?',
  expediteur: 'Alexandre',
  destinataire: null,
  variablesManquantes: [],
  contactNom: 'Claire Moreau',
  contactPoste: null,
  contactEntreprise: null,
  score: null,
  pourquoi: null,
  etapePosition: 2,
  etapeCode: 'relance_linkedin',
  canal: 'linkedin_message',
  heurePrevue: null,
  statut: 'pending_approval',
  texteModifie: false,
  retouchable: true,
  version: 0,
  mentionOrigine: null,
};

function rendreTiroir(apercu: ApercuEnvoi, extra: { editionInitiale?: boolean; libelles?: Partial<TiroirRelectureLibelles> } = {}) {
  return renderToStaticMarkup(
    <TiroirRelecture
      actionId="a1"
      contactId="c1"
      campagneId="camp-1"
      organisationId="org-1"
      apercu={apercu}
      libelles={{ ...LIBELLES_TIROIR, ...extra.libelles }}
      editionInitiale={extra.editionInitiale}
    />,
  );
}

describe('TiroirRelecture : retoucher', () => {
  it('un envoi retouchable propose « Modifier le texte », actif', () => {
    const html = rendreTiroir(APERCU);
    const bouton = html.match(/<button[^>]*>Modifier le texte<\/button>/)?.[0] ?? '';
    expect(bouton).not.toBe('');
    expect(bouton).not.toContain('disabled');
  });

  it('une invitation ou un courrier en attente d’accord : Écarter et Envoyer tel quel, sans « Modifier le texte »', () => {
    for (const canal of ['linkedin_invite', 'letter'] as const) {
      const html = rendreTiroir({ ...APERCU, canal, retouchable: false });
      expect(html).toContain('Écarter');
      expect(html).toContain('Envoyer tel quel');
      expect(html).not.toContain('Modifier le texte');
    }
  });

  it('un envoi non retouchable ne montre aucun bouton de retouche', () => {
    const html = rendreTiroir({ ...APERCU, retouchable: false });
    expect(html).not.toContain('Modifier le texte');
  });

  it('en édition : textarea pré-rempli, compteur, mention « seulement », et les trois boutons sur un envoi à relire', () => {
    const html = rendreTiroir(APERCU, { editionInitiale: true });
    expect(html).toMatch(/<textarea[^>]*maxLength="8000"[^>]*>Bonjour Claire, un café \?<\/textarea>/);
    expect(html).toContain('charCount');
    expect(html).toContain('Modifié pour Claire seulement');
    expect(html).toContain('Annuler');
    expect(html).toContain('>Enregistrer<');
    expect(html).toContain('Enregistrer et envoyer');
  });

  it('en édition d’un envoi déjà accordé : pas d’« Enregistrer et envoyer »', () => {
    const html = rendreTiroir({ ...APERCU, statut: 'scheduled' }, { editionInitiale: true });
    expect(html).toContain('>Enregistrer<');
    expect(html).not.toContain('Enregistrer et envoyer');
  });

  it('la mention d’origine, déjà résolue dans la langue du contact, suit la zone de texte', () => {
    const html = rendreTiroir(APERCU, { editionInitiale: true, libelles: { mentionOrigine: 'Vous recevez ce message parce que…' } });
    expect(html).toMatch(/<p class="jr-aide">Vous recevez ce message parce que…<\/p>/);
  });

  it('un envoi retouché affiche la puce « Texte modifié » et « Revenir au texte du modèle »', () => {
    const html = rendreTiroir({ ...APERCU, texteModifie: true });
    expect(html).toContain('Texte modifié');
    expect(html).toContain('Revenir au texte du modèle');
  });

  it('un envoi non retouché n’affiche ni la puce ni le retour au modèle', () => {
    const html = rendreTiroir(APERCU);
    expect(html).not.toContain('Texte modifié');
    expect(html).not.toContain('Revenir au texte du modèle');
  });
});

/**
 * D6 (R39) : le pied n'offre d'actions que sur un envoi encore à relire (`dejaTraite` nul, calculé côté
 * page) ; sinon une ligne discrète les remplace, jamais les deux. « Modifier le texte » vit dans le corps.
 * `PiedTiroirRelecture` est testable seul : il n'appelle aucun hook de navigation.
 */
describe('PiedTiroirRelecture', () => {
  it('un envoi à relire affiche Écarter et Envoyer tel quel', () => {
    const html = renderToStaticMarkup(<PiedTiroirRelecture {...PIED} aApprouver />);
    expect(html).toContain('Écarter');
    expect(html).toContain('Envoyer tel quel');
  });

  it('un envoi planifié ou accordé n’a qu’Écarter', () => {
    const html = renderToStaticMarkup(<PiedTiroirRelecture {...PIED} />);
    expect(html).toContain('Écarter');
    expect(html).not.toContain('Envoyer tel quel');
  });

  it('en édition : Annuler et Enregistrer, et Enregistrer et envoyer seulement s’il y a un accord à donner', () => {
    const sans = renderToStaticMarkup(<PiedTiroirRelecture {...PIED} enEdition />);
    expect(sans).toContain('Annuler');
    expect(sans).toContain('>Enregistrer<');
    expect(sans).not.toContain('Enregistrer et envoyer');
    expect(sans).not.toContain('>Écarter<');
    const avec = renderToStaticMarkup(<PiedTiroirRelecture {...PIED} enEdition aApprouver />);
    expect(avec).toContain('Enregistrer et envoyer');
  });

  it('un envoi bloqué faute d’accroche : pas d’Envoyer tel quel, mais Enregistrer et envoyer en édition', () => {
    const lecture = renderToStaticMarkup(<PiedTiroirRelecture {...PIED} peutRetoucherEtApprouver />);
    expect(lecture).toContain('>Écarter<');
    expect(lecture).not.toContain('Envoyer tel quel');
    const edition = renderToStaticMarkup(<PiedTiroirRelecture {...PIED} enEdition peutRetoucherEtApprouver />);
    expect(edition).toContain('Enregistrer et envoyer');
  });

  it('un envoi déjà traité affiche la ligne discrète, pas les boutons', () => {
    const html = renderToStaticMarkup(
      <PiedTiroirRelecture {...PIED} aApprouver dejaTraite="Cet envoi est échoué : plus rien à relire." />,
    );
    expect(html).toContain('Cet envoi est échoué : plus rien à relire.');
    expect(html).not.toContain('Envoyer tel quel');
    expect(html).not.toContain('>Écarter<');
  });

  it('sans contact identifié, Écarter est désactivé', () => {
    const html = renderToStaticMarkup(<PiedTiroirRelecture {...PIED} peutEcarter={false} />);
    expect(html).toContain('disabled');
  });
});
