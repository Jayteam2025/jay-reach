import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import type { ResultatExemple } from '../../app/actions/accroche-exemple';

vi.mock('next-intl', () => ({
  useTranslations:
    (ns: string) =>
    (cle: string, params?: Record<string, unknown>): string =>
      `${ns}.${cle}${params ? JSON.stringify(params) : ''}`,
}));
vi.mock('../../app/actions/accroche-exemple', () => ({ actionVoirExempleAccroche: vi.fn() }));

const { VueExemple, montresApres } = await import('./ExempleAccroche');

type Ecrit = Extract<ResultatExemple, { etat: 'ecrit' }>;

const PERSONNE: Ecrit['personne'] = {
  enrollmentId: '11111111-1111-4111-8111-111111111111',
  prenom: 'Camille',
  initialeNom: 'T',
  titre: 'Responsable des ventes',
  entreprise: 'Exemple SARL',
  campagneNom: 'Campagne fictive',
  memeCampagne: false,
};

const ECRIT: Ecrit = {
  etat: 'ecrit',
  personne: PERSONNE,
  accroche: 'Vu ta réaction au post sur la prospection terrain.',
  angle: 'post_reagi',
  message: 'Bonjour Camille,\nVu ta réaction au post sur la prospection terrain.\nOn en parle ?',
  sujet: null,
  longueur: 80,
  limite: null,
  manquantes: [],
};

function vue(resultat: ResultatExemple | null, extra: Partial<{ erreur: boolean; pending: boolean; perime: boolean; dejaMontres: number }> = {}) {
  return renderToStaticMarkup(
    <VueExemple
      resultat={resultat}
      erreur={extra.erreur ?? false}
      pending={extra.pending ?? false}
      perime={extra.perime ?? false}
      dejaMontres={extra.dejaMontres ?? 0}
      onVoir={vi.fn()}
      onAutre={vi.fn()}
    />,
  );
}

describe('VueExemple', () => {
  it('avant tout clic : seul le bouton « Voir un exemple », pas « Un autre »', () => {
    const html = vue(null);
    expect(html).toContain('campagne.sequence.example.see');
    expect(html).not.toContain('campagne.sequence.example.another');
  });

  it('pendant l’écriture : bouton désactivé et libellé d’attente', () => {
    const html = vue(null, { pending: true });
    expect(html).toContain('campagne.sequence.example.writing');
    expect(html).toMatch(/<button[^>]*disabled/);
  });

  it('exemple écrit : pour qui, d’où, message rendu avec l’accroche surlignée, angle', () => {
    const html = vue(ECRIT);
    expect(html).toContain('Camille T.');
    expect(html).toContain('Responsable des ventes');
    expect(html).toContain('Campagne fictive');
    expect(html).toContain('<mark class="jr-accroche-exemple">Vu ta réaction au post sur la prospection terrain.</mark>');
    expect(html).toContain('Bonjour Camille,');
    expect(html).toContain('reglages.ton.angles.post_reagi');
    expect(html).toContain('campagne.sequence.example.another');
    expect(html).not.toContain('example.length');
  });

  it('une personne de la campagne éditée est dite « de cette campagne »', () => {
    const html = vue({ ...ECRIT, personne: { ...PERSONNE, memeCampagne: true } });
    expect(html).toContain('example.fromThisCampaign');
    expect(html).not.toContain('Campagne fictive');
  });

  it('longueur affichée quand une limite existe, variables manquantes signalées', () => {
    const html = vue({ ...ECRIT, limite: 300, manquantes: ['entreprise'] });
    expect(html).toContain('example.length{&quot;longueur&quot;:80,&quot;limite&quot;:300}');
    expect(html).toContain('campagne.sequence.preview.missing');
  });

  it('texte modifié depuis l’exemple : la mention de péremption apparaît', () => {
    expect(vue(ECRIT, { perime: true })).toContain('example.stale');
    expect(vue(ECRIT)).not.toContain('example.stale');
  });

  it('accroche introuvable dans le message : texte brut, pas de surlignage', () => {
    const html = vue({ ...ECRIT, accroche: 'Phrase absente.' });
    expect(html).not.toContain('<mark');
  });

  it('sans texte, motif connu : motif traduit et invitation à essayer un autre contact', () => {
    const html = vue({ etat: 'sans_texte', personne: PERSONNE, statut: 'guard_failed', motif: 'nom_propre' });
    expect(html).toContain('campagne.fiche.opener.reasons.nom_propre');
    expect(html).toContain('example.tryAnother');
    expect(html).toContain('example.another');
  });

  it('refus du modèle : son motif tel quel', () => {
    const html = vue({ etat: 'sans_texte', personne: PERSONNE, statut: 'refused', motif: 'Aucun fait exploitable.' });
    expect(html).toContain('Aucun fait exploitable.');
  });

  const SANS_PERSONNE: [ResultatExemple, string][] = [
    [{ etat: 'plafond_atteint' }, 'example.capReached'],
    [{ etat: 'sans_cle' }, 'example.noKey'],
    [{ etat: 'indisponible' }, 'example.unavailable'],
  ];
  it.each(SANS_PERSONNE)('état %o : son message', (resultat, cle) => {
    expect(vue(resultat)).toContain(cle);
  });

  it('aucun contact au premier clic, puis plus d’autre contact après des « Un autre »', () => {
    expect(vue({ etat: 'aucun_contact' })).toContain('example.noContact');
    const apres = vue({ etat: 'aucun_contact' }, { dejaMontres: 2 });
    expect(apres).toContain('example.noMoreContact');
    expect(apres).toContain('example.another');
  });

  it('échec de l’action : un message générique, jamais de détail', () => {
    expect(vue(null, { erreur: true })).toContain('example.unavailable');
  });
});

describe('montresApres', () => {
  const A = '22222222-2222-4222-8222-222222222222';

  it('« Un autre » cumule la personne montrée', () => {
    expect(montresApres([A], true, ECRIT)).toEqual([A, PERSONNE.enrollmentId]);
  });

  it('« Voir » repart de zéro', () => {
    expect(montresApres([A], false, ECRIT)).toEqual([PERSONNE.enrollmentId]);
  });

  it('une réponse sans personne garde la liste d’un « Un autre » et vide celle d’un « Voir »', () => {
    expect(montresApres([A], true, { etat: 'aucun_contact' })).toEqual([A]);
    expect(montresApres([A], false, { etat: 'plafond_atteint' })).toEqual([]);
  });

  it('jamais plus de 50 exclusions, les plus anciennes tombent', () => {
    const cinquante = Array.from({ length: 50 }, (_, i) => `00000000-0000-4000-8000-${String(i).padStart(12, '0')}`);
    const apres = montresApres(cinquante, true, ECRIT);
    expect(apres).toHaveLength(50);
    expect(apres[49]).toBe(PERSONNE.enrollmentId);
    expect(apres[0]).toBe(cinquante[1]);
  });
});
