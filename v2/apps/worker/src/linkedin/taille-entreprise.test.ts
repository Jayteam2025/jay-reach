import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import { ErreurCollecte } from './engageurs.js';
import type { Pilote } from './navigateur.js';
import {
  ENTETES_VOYAGER,
  ErreurTaille,
  FONCTION_VENTES,
  QUERY_ID_COMPTAGE_VENTES,
  compterVentes,
  lireEmployeur,
  lireNombreVentes,
  releverEmployeur,
  urlComptageVentes,
  urlPositionGroups,
} from './taille-entreprise.js';

const charger = (nom: string): unknown => JSON.parse(readFileSync(new URL(`./fixtures/taille/${nom}`, import.meta.url), 'utf8'));

// Les variantes sont derivees par programme depuis la fixture : la forme vient du releve reel,
// jamais d'un objet ecrit a la main (une fixture maison ne prouve rien).
type Ligne = Record<string, unknown>;
const Ligne = z.record(z.string(), z.unknown());
const Fiche = z.object({ data: z.unknown(), included: z.array(Ligne) });
const Periode = z.object({ startDate: z.object({ year: z.number(), month: z.number() }), endDate: z.unknown().optional() });

const estPosition = (l: Ligne): boolean => typeof l.$type === 'string' && l.$type.endsWith('.Position');
const enCours = (l: Ligne): boolean => estPosition(l) && Periode.parse(l.timePeriod).endDate === undefined;

function variante(source: string, modifier: (included: Ligne[]) => Ligne[]): unknown {
  const f = Fiche.parse(structuredClone(charger(source)));
  return { ...f, included: modifier(f.included) };
}

const cloreLaPeriode = (l: Ligne): Ligne => ({ ...l, timePeriod: { ...Periode.parse(l.timePeriod), endDate: { month: 1, year: 2024 } } });
const rouvrirLaPeriode = (l: Ligne): Ligne => {
  const { endDate: _fin, ...reste } = Periode.parse(l.timePeriod);
  return { ...l, timePeriod: reste };
};
const idDe = (urn: unknown): string => String(urn).split(':').pop() ?? '';

describe('lireEmployeur', () => {
  it('rend l employeur du poste en cours avec sa tranche', () => {
    expect(lireEmployeur(charger('positionGroups-deux-postes.json'))).toEqual({
      companyId: '7001',
      universalName: 'entreprise-fictive-7001',
      nom: 'Entreprise fictive 7001',
      tranche: { min: 201, max: 500 },
    });
  });

  it('aucun poste en cours : sans_poste_en_cours', () => {
    const corps = variante('positionGroups-deux-postes.json', (inc) => inc.map((l) => (enCours(l) ? cloreLaPeriode(l) : l)));
    expect(lireEmployeur(corps)).toEqual({ inconnue: 'sans_poste_en_cours' });
  });

  it('poste en cours sans companyUrn : entreprise_sans_page', () => {
    const corps = variante('positionGroups-deux-postes.json', (inc) =>
      inc.map((l) => {
        if (!enCours(l)) return l;
        const { companyUrn: _c, ...reste } = l;
        return reste;
      }),
    );
    expect(lireEmployeur(corps)).toEqual({ inconnue: 'entreprise_sans_page' });
  });

  it('poste en cours dont l entreprise n a pas de fiche : entreprise_sans_page', () => {
    const corps = variante('positionGroups-deux-postes.json', (inc) => inc.filter((l) => !String(l.$type).endsWith('.MiniCompany')));
    expect(lireEmployeur(corps)).toEqual({ inconnue: 'entreprise_sans_page' });
  });

  it('deux postes en cours : le plus recent par startDate gagne', () => {
    const source = Fiche.parse(charger('positionGroups-multi.json')).included;
    const courant = source.find(enCours);
    // Un poste termine, d'une autre entreprise, mais plus ancien que le poste en cours.
    const ancien = source.find((l) => estPosition(l) && !enCours(l) && l.companyUrn && l.companyUrn !== courant?.companyUrn);
    if (!courant || !ancien) throw new Error('fixture inattendue');
    expect(Periode.parse(ancien.timePeriod).startDate.year).toBeLessThan(Periode.parse(courant.timePeriod).startDate.year);

    const corps = variante('positionGroups-multi.json', (inc) => inc.map((l) => (l.entityUrn === ancien.entityUrn ? rouvrirLaPeriode(l) : l)));
    const r = lireEmployeur(corps);
    if ('inconnue' in r) throw new Error('employeur attendu');
    expect(r.companyId).toBe(idDe(courant.companyUrn));
    expect(r.companyId).not.toBe(idDe(ancien.companyUrn));
  });

  it('deux postes en cours : l ordre dans la reponse ne decide pas', () => {
    const source = Fiche.parse(charger('positionGroups-multi.json')).included;
    const courant = source.find(enCours);
    const ancien = source.find((l) => estPosition(l) && !enCours(l) && l.companyUrn && l.companyUrn !== courant?.companyUrn);
    const corps = variante('positionGroups-multi.json', (inc) =>
      inc.map((l) => (l.entityUrn === ancien?.entityUrn ? rouvrirLaPeriode(l) : l)).reverse(),
    );
    const r = lireEmployeur(corps);
    if ('inconnue' in r) throw new Error('employeur attendu');
    expect(r.companyId).toBe(idDe(courant?.companyUrn));
  });

  it('poste en cours sans employeeCountRange : tranche null', () => {
    const corps = variante('positionGroups-deux-postes.json', (inc) =>
      inc.map((l) => {
        if (!enCours(l)) return l;
        const { employeeCountRange: _t, ...company } = Ligne.parse(l.company);
        return { ...l, company };
      }),
    );
    expect(lireEmployeur(corps)).toMatchObject({ companyId: '7001', tranche: null });
  });

  it('tranche sans end : max null', () => {
    const corps = variante('positionGroups-deux-postes.json', (inc) =>
      inc.map((l) => (enCours(l) ? { ...l, company: { ...Ligne.parse(l.company), employeeCountRange: { start: 10001 } } } : l)),
    );
    expect(lireEmployeur(corps)).toMatchObject({ tranche: { min: 10001, max: null } });
  });

  it('un poste sans timePeriod ne devient pas « sans poste en cours »', () => {
    const corps = variante('positionGroups-deux-postes.json', (inc) =>
      inc.map((l) => {
        if (!estPosition(l)) return l;
        const { timePeriod: _t, ...reste } = l;
        return reste;
      }),
    );
    expect(() => lireEmployeur(corps)).toThrow(expect.objectContaining({ motif: 'reponse_non_comprise' }));
  });

  it('un poste en cours illisible parmi des postes lisibles ne les fait pas disparaitre', () => {
    const corps = variante('positionGroups-deux-postes.json', (inc) =>
      inc.map((l) => (estPosition(l) && !enCours(l) && l === inc.find((x) => estPosition(x) && !enCours(x)) ? { ...l, timePeriod: 'x' } : l)),
    );
    expect(lireEmployeur(corps)).toMatchObject({ companyId: '7001' });
  });

  it('endDate null vaut poste en cours', () => {
    const corps = variante('positionGroups-deux-postes.json', (inc) =>
      inc.map((l) => (enCours(l) ? { ...l, timePeriod: { ...Periode.parse(l.timePeriod), endDate: null } } : l)),
    );
    expect(lireEmployeur(corps)).toMatchObject({ companyId: '7001' });
  });

  it('une reponse sans included leve reponse_non_comprise', () => {
    expect(() => lireEmployeur({ data: {} })).toThrow(expect.objectContaining({ motif: 'reponse_non_comprise' }));
  });

  it('included vide (forme valide, aucun poste) reste sans_poste_en_cours', () => {
    expect(lireEmployeur({ data: {}, included: [] })).toEqual({ inconnue: 'sans_poste_en_cours' });
  });

  it('un corps non compris leve reponse_non_comprise', () => {
    for (const corps of [{}, null, 'texte', { included: 3 }]) {
      expect(() => lireEmployeur(corps)).toThrow(ErreurTaille);
      expect(() => lireEmployeur(corps)).toThrow(expect.objectContaining({ motif: 'reponse_non_comprise' }));
    }
  });
});

describe('lireNombreVentes', () => {
  it('rend le premier totalResultCount', () => {
    expect(lireNombreVentes(200, charger('comptage-ventes.json'))).toBe(95);
  });

  const corpsComptage = (total: unknown): unknown => ({ data: { data: { searchDashClustersByAll: { metadata: { totalResultCount: total } } } } });

  it('un vrai zero reste un zero', () => {
    expect(lireNombreVentes(200, corpsComptage(0))).toBe(0);
  });

  it('un totalResultCount ailleurs, meme en premier, est ignore', () => {
    const leurre = { included: [{ totalResultCount: 1 }], ...Ligne.parse(charger('comptage-ventes.json')) };
    expect(Object.keys(leurre)[0]).toBe('included');
    expect(lireNombreVentes(200, leurre)).toBe(95);
    // Sans le chemin mesure, un leurre seul ne donne rien : pas de repli en profondeur.
    expect(() => lireNombreVentes(200, { included: [{ totalResultCount: 1 }] })).toThrow(expect.objectContaining({ motif: 'comptage_illisible' }));
  });

  it('un queryId mort (500) leve comptage_illisible', () => {
    const mort = z.object({ statut: z.number(), corps: z.string() }).parse(charger('comptage-queryid-mort.json'));
    expect(() => lireNombreVentes(mort.statut, mort.corps)).toThrow(ErreurTaille);
    expect(() => lireNombreVentes(mort.statut, mort.corps)).toThrow(expect.objectContaining({ motif: 'comptage_illisible' }));
  });

  it('un compte absent ou invalide leve comptage_illisible, jamais 0', () => {
    for (const corps of [{ data: {} }, null, 'x', { totalResultCount: 95 }, corpsComptage('95'), corpsComptage(-1), corpsComptage(1.5), corpsComptage(undefined)]) {
      expect(() => lireNombreVentes(200, corps)).toThrow(expect.objectContaining({ motif: 'comptage_illisible' }));
    }
  });
});

describe('adresses', () => {
  it('urlComptageVentes porte entreprise, fonction et queryId', () => {
    const u = urlComptageVentes('123');
    expect(u).toContain('currentCompany,value:List(123)');
    expect(u).toContain(`currentFunction,value:List(${FONCTION_VENTES})`);
    expect(u).toContain(`queryId=${QUERY_ID_COMPTAGE_VENTES}`);
    expect(u.startsWith('https://www.linkedin.com/voyager/api/graphql?')).toBe(true);
  });

  it('urlPositionGroups encode le nom public', () => {
    expect(urlPositionGroups('jean-dupont')).toBe('https://www.linkedin.com/voyager/api/identity/profiles/jean-dupont/positionGroups');
    expect(urlPositionGroups('a b/é')).toContain(encodeURIComponent('a b/é'));
  });
});

function pilote(reponse: { statut: number; corps: string }): { p: Pick<Pilote, 'requete'>; appels: { url: string; entetes: unknown }[] } {
  const appels: { url: string; entetes: unknown }[] = [];
  const p: Pick<Pilote, 'requete'> = {
    requete: async (url, entetes) => {
      appels.push({ url, entetes });
      return reponse;
    },
  };
  return { p, appels };
}

describe('releverEmployeur / compterVentes', () => {
  it('une requete, avec les en-tetes Voyager', async () => {
    const { p, appels } = pilote({ statut: 200, corps: JSON.stringify(charger('positionGroups-deux-postes.json')) });
    expect(await releverEmployeur(p, 'jean-dupont')).toMatchObject({ companyId: '7001' });
    expect(appels).toEqual([{ url: urlPositionGroups('jean-dupont'), entetes: ENTETES_VOYAGER }]);
  });

  it('compte les commerciaux en une requete', async () => {
    const { p, appels } = pilote({ statut: 200, corps: JSON.stringify(charger('comptage-ventes.json')) });
    expect(await compterVentes(p, '7001')).toBe(95);
    expect(appels).toHaveLength(1);
    expect(appels[0]?.url).toBe(urlComptageVentes('7001'));
  });

  it('un corps qui n est pas du JSON est non compris', async () => {
    await expect(releverEmployeur(pilote({ statut: 200, corps: '<html>' }).p, 'x')).rejects.toMatchObject({ motif: 'reponse_non_comprise' });
    await expect(compterVentes(pilote({ statut: 200, corps: '<html>' }).p, '1')).rejects.toMatchObject({ motif: 'comptage_illisible' });
  });

  it('401/403/999 sont des frictions bloquantes', async () => {
    for (const statut of [401, 403, 999]) {
      await expect(releverEmployeur(pilote({ statut, corps: '' }).p, 'x')).rejects.toBeInstanceOf(ErreurCollecte);
      await expect(compterVentes(pilote({ statut, corps: '' }).p, '1')).rejects.toBeInstanceOf(ErreurCollecte);
    }
  });

  it('429 est une friction de rythme', async () => {
    await expect(releverEmployeur(pilote({ statut: 429, corps: '' }).p, 'x')).rejects.toBeInstanceOf(ErreurCollecte);
    await expect(compterVentes(pilote({ statut: 429, corps: '' }).p, '1')).rejects.toBeInstanceOf(ErreurCollecte);
  });

  it('un 500 au comptage est comptage_illisible, pas une friction', async () => {
    await expect(compterVentes(pilote({ statut: 500, corps: '{}' }).p, '1')).rejects.toMatchObject({ motif: 'comptage_illisible' });
  });
});
