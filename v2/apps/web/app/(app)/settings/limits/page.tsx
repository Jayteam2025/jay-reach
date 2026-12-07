import { getTranslations } from 'next-intl/server';
import {
  compterPostsLinkedInDuJour,
  compterRequetesLinkedIn,
  jourCourantDansFuseau,
  lireConsommationDuJour,
  lireReglages,
  lireReglagesDetail,
  type ClePlafond,
} from '@jay-reach/core';
import { contexteCourant } from '../../../../lib/contexte';
import { FUSEAU_PAR_DEFAUT } from '../../../../lib/dates';
import { libelleModification } from '../../../../lib/libelle-modification';
import {
  parametresScoringTexte,
  parametresValeurConsommation,
  pourcentageJauge,
  tonJauge,
} from '../../../../lib/plafonds-affichage';
import { BarreProgression, Carte } from '../../../../components/ui';
import { TablePlafonds, type LignePlafond } from '../../../../components/reglages/TablePlafonds';

export const revalidate = 0;

/** Les douze lignes éditables de cet écran (spec lot 2 §7) — dans l'ordre de la maquette `reglages-plafonds.html`. `fuseau` (6ᵉ clé de `CLES_REGLAGES`) se règle dans Réglages › Compte (tâche 23), pas ici. */
const ORDRE_LIGNES: readonly ClePlafond[] = [
  'scoring_par_jour',
  'enrichissements_par_jour',
  'accroches_par_jour',
  'exemples_accroche_par_jour',
  'linkedin_posts_par_jour',
  'linkedin_requetes_par_heure',
  'linkedin_personnes_par_passage',
  'linkedin_attente_acceptation_jours',
  'score_min_defaut',
  'relecture_premiers_envois_defaut',
  'age_max_offres_jours',
  'enrichissement_age_max_jours',
];

/**
 * Les plafonds qui bornent un VOLUME produit : à zéro, ils arrêtent la machine, et l'écran doit
 * le montrer. Les autres lignes sont des seuils ou des délais (score minimum, relecture, âge
 * des offres, âge d'achat d'une adresse, jours d'attente de l'acceptation d'une invitation) : un zéro y est une valeur ordinaire,
 * et `relecture_premiers_envois_defaut` vaut même zéro par défaut. Les confondre ferait crier l'écran
 * sur une organisation parfaitement saine.
 */
const PLAFONDS_DE_VOLUME: ReadonlySet<string> = new Set<ClePlafond>([
  'scoring_par_jour',
  'enrichissements_par_jour',
  'accroches_par_jour',
  'exemples_accroche_par_jour',
  'linkedin_posts_par_jour',
  'linkedin_requetes_par_heure',
  'linkedin_personnes_par_passage',
]);

const UNE_HEURE_MS = 3_600_000;

export default async function PlafondsPage() {
  const t = await getTranslations('reglages.plafonds');
  const ctx = await contexteCourant();

  const reglages = await lireReglages(ctx);
  const maintenant = new Date();
  const fuseau = String(reglages.fuseau || FUSEAU_PAR_DEFAUT);
  const [detail, consommation, postsDuJour, requetesDeLHeure] = await Promise.all([
    lireReglagesDetail(ctx, reglages),
    lireConsommationDuJour(ctx, reglages),
    // Les deux compteurs de la collecte LinkedIn : les mêmes que ceux de l'écran LinkedIn, pour
    // que les deux pages ne puissent pas annoncer des chiffres différents du même plafond.
    compterPostsLinkedInDuJour(ctx, jourCourantDansFuseau(fuseau, maintenant), fuseau),
    compterRequetesLinkedIn(ctx, new Date(maintenant.getTime() - UNE_HEURE_MS)),
  ]);
  const parCle = new Map(detail.map((d) => [d.cle, d]));
  const peutModifier = ctx.role === 'admin' || ctx.role === 'owner';

  const libellesLignes: Record<string, { nom: string; description: string; suffixe?: string }> = {
    scoring_par_jour: { nom: t('lignes.scoringParJour.nom'), description: t('lignes.scoringParJour.description') },
    enrichissements_par_jour: {
      nom: t('lignes.enrichissementsParJour.nom'),
      description: t('lignes.enrichissementsParJour.description'),
    },
    accroches_par_jour: {
      nom: t('lignes.accrochesParJour.nom'),
      description: t('lignes.accrochesParJour.description'),
    },
    exemples_accroche_par_jour: {
      nom: t('lignes.exemplesAccrocheParJour.nom'),
      description: t('lignes.exemplesAccrocheParJour.description'),
    },
    linkedin_posts_par_jour: {
      nom: t('lignes.linkedinPostsParJour.nom'),
      description: t('lignes.linkedinPostsParJour.description'),
    },
    linkedin_requetes_par_heure: {
      nom: t('lignes.linkedinRequetesParHeure.nom'),
      description: t('lignes.linkedinRequetesParHeure.description'),
    },
    linkedin_personnes_par_passage: {
      nom: t('lignes.linkedinPersonnesParPassage.nom'),
      description: t('lignes.linkedinPersonnesParPassage.description'),
    },
    linkedin_attente_acceptation_jours: {
      nom: t('lignes.linkedinAttenteAcceptationJours.nom'),
      description: t('lignes.linkedinAttenteAcceptationJours.description'),
      suffixe: t('lignes.linkedinAttenteAcceptationJours.suffixe'),
    },
    score_min_defaut: { nom: t('lignes.scoreMinDefaut.nom'), description: t('lignes.scoreMinDefaut.description') },
    relecture_premiers_envois_defaut: {
      nom: t('lignes.relecturePremiersEnvoisDefaut.nom'),
      description: t('lignes.relecturePremiersEnvoisDefaut.description'),
    },
    age_max_offres_jours: {
      nom: t('lignes.ageMaxOffresJours.nom'),
      description: t('lignes.ageMaxOffresJours.description'),
      suffixe: t('lignes.ageMaxOffresJours.suffixe'),
    },
    enrichissement_age_max_jours: {
      nom: t('lignes.enrichissementAgeMaxJours.nom'),
      description: t('lignes.enrichissementAgeMaxJours.description'),
      suffixe: t('lignes.enrichissementAgeMaxJours.suffixe'),
    },
  };

  /**
   * Ce qui est déjà consommé sur chaque plafond, composé ici et pas dans le composant. Une clé
   * absente de cette table n'a pas de compteur : `linkedin_personnes_par_passage` se compte par
   * passage et non par période, et les trois seuils ne se consomment pas du tout.
   */
  const utiliseParCle: Partial<Record<ClePlafond, number>> = {
    scoring_par_jour: consommation.scoring.utilise,
    enrichissements_par_jour: consommation.enrichissement.utilise,
    accroches_par_jour: consommation.accroches.utilise,
    exemples_accroche_par_jour: consommation.exemplesAccroche.utilise,
    linkedin_posts_par_jour: postsDuJour,
    linkedin_requetes_par_heure: requetesDeLHeure,
  };

  const lignes: LignePlafond[] = ORDRE_LIGNES.map((cle) => {
    const d = parCle.get(cle)!;
    const libelle = libellesLignes[cle]!;
    const utilise = utiliseParCle[cle];
    const plafond = typeof d.valeur === 'number' ? d.valeur : null;
    return {
      cle,
      nom: libelle.nom,
      description: libelle.description,
      consommation:
        utilise === undefined
          ? null
          : {
              texte: t('consommation.valeur', parametresValeurConsommation(utilise, plafond)),
              pourcentage: pourcentageJauge(utilise, plafond),
              ton: tonJauge(utilise, plafond),
            },
      arret:
        PLAFONDS_DE_VOLUME.has(cle) && d.valeur === 0
          ? t(cle === 'enrichissements_par_jour' ? 'table.arreteEnrichissement' : 'table.arrete')
          : undefined,
      valeur: d.valeur,
      conseillee: d.defaut,
      modifie: libelleModification(d.modifiePar, d.modifieLe, (cle, valeurs) => t(`table.${cle}`, valeurs), maintenant, fuseau),
      type: 'nombre',
      suffixe: libelle.suffixe,
    };
  });

  return (
    <div style={{ display: 'grid', gap: 16, alignContent: 'start', minWidth: 0 }}>
      <div className="jr-section-entete">
        <div>
          <h2>{t('title')}</h2>
          <p>{t('lead')}</p>
        </div>
      </div>

      <div className="jr-deux-colonnes">
        <Carte titre={t('consommation.title')}>
          <div className="jr-cle-valeur">
            <span>{t('consommation.scoring')}</span>
            <b>{t('consommation.valeur', parametresValeurConsommation(consommation.scoring.utilise, consommation.scoring.plafond))}</b>
          </div>
          <BarreProgression
            valeur={pourcentageJauge(consommation.scoring.utilise, consommation.scoring.plafond)}
            ton={tonJauge(consommation.scoring.utilise, consommation.scoring.plafond)}
          />
          <div className="jr-cle-valeur">
            <span>{t('consommation.enrichissement')}</span>
            <b>
              {t(
                'consommation.valeur',
                parametresValeurConsommation(consommation.enrichissement.utilise, consommation.enrichissement.plafond),
              )}
            </b>
          </div>
          <BarreProgression
            valeur={pourcentageJauge(consommation.enrichissement.utilise, consommation.enrichissement.plafond)}
            ton={tonJauge(consommation.enrichissement.utilise, consommation.enrichissement.plafond)}
          />
          <div className="jr-cle-valeur">
            <span>{t('consommation.accroches')}</span>
            <b>{t('consommation.valeur', parametresValeurConsommation(consommation.accroches.utilise, consommation.accroches.plafond))}</b>
          </div>
          <BarreProgression
            valeur={pourcentageJauge(consommation.accroches.utilise, consommation.accroches.plafond)}
            ton={tonJauge(consommation.accroches.utilise, consommation.accroches.plafond)}
          />
          <div className="jr-cle-valeur">
            <span>{t('consommation.exemplesAccroche')}</span>
            <b>{t('consommation.valeur', parametresValeurConsommation(consommation.exemplesAccroche.utilise, consommation.exemplesAccroche.plafond))}</b>
          </div>
          <BarreProgression
            valeur={pourcentageJauge(consommation.exemplesAccroche.utilise, consommation.exemplesAccroche.plafond)}
            ton={tonJauge(consommation.exemplesAccroche.utilise, consommation.exemplesAccroche.plafond)}
          />
          <div className="jr-cle-valeur">
            <span>{t('consommation.envois')}</span>
            <b>{t('consommation.valeur', parametresValeurConsommation(consommation.envois.utilise, consommation.envois.plafond))}</b>
          </div>
          <BarreProgression
            valeur={pourcentageJauge(consommation.envois.utilise, consommation.envois.plafond)}
            ton={tonJauge(consommation.envois.utilise, consommation.envois.plafond)}
          />
          <p className="jr-aide" style={{ marginTop: 8 }}>
            {t('consommation.aide', { fuseau })}
          </p>
        </Carte>

        <Carte titre={t('protection.title')}>
          <div style={{ fontSize: 13.5, display: 'grid', gap: 8 }}>
            <p style={{ margin: 0 }}>
              <b>{t('protection.scoringTitre')}</b> : {t('protection.scoringTexte', parametresScoringTexte(consommation.scoring.plafond))}
            </p>
            <p style={{ margin: 0 }}>
              <b>{t('protection.enrichissementTitre')}</b> : {t('protection.enrichissementTexte')}
            </p>
            <p style={{ margin: 0 }}>
              <b>{t('protection.defautsTitre')}</b> : {t('protection.defautsTexte')}
            </p>
          </div>
        </Carte>
      </div>

      <TablePlafonds
        lignes={lignes}
        peutModifier={peutModifier}
        libelles={{
          colReglage: t('table.colReglage'),
          colConsomme: t('table.colConsomme'),
          colValeur: t('table.colValeur'),
          colConseillee: t('table.colConseillee'),
          colModifie: t('table.colModifie'),
          modifier: t('table.modifier'),
          enregistrer: t('table.enregistrer'),
          annuler: t('table.annuler'),
          erreurNombre: t('table.erreurNombre'),
          sansObjet: t('table.sansObjet'),
        }}
      />

      <div className="jr-section-entete">
        <div>
          <h2>{t('ailleurs.title')}</h2>
          <p>{t('ailleurs.lead')}</p>
        </div>
      </div>
      <div className="jr-carte">
        <table className="jr-table">
          <thead>
            <tr>
              <th>{t('ailleurs.colReglage')}</th>
              <th>{t('ailleurs.colNiveau')}</th>
              <th>{t('ailleurs.colOu')}</th>
            </tr>
          </thead>
          <tbody>
            <tr>
              <td>{t('ailleurs.boites.reglage')}</td>
              <td className="jr-secondaire">{t('ailleurs.boites.niveau')}</td>
              <td>
                <a className="jr-lien" href="/settings/senders">
                  {t('ailleurs.boites.lien')}
                </a>
              </td>
            </tr>
            <tr>
              <td>{t('ailleurs.campagnes.reglage')}</td>
              <td className="jr-secondaire">{t('ailleurs.campagnes.niveau')}</td>
              <td>
                <a className="jr-lien" href="/campaigns">
                  {t('ailleurs.campagnes.lien')}
                </a>
              </td>
            </tr>
            <tr>
              <td>{t('ailleurs.sources.reglage')}</td>
              <td className="jr-secondaire">{t('ailleurs.sources.niveau')}</td>
              <td>
                <a className="jr-lien" href="/campaigns">
                  {t('ailleurs.sources.lien')}
                </a>
              </td>
            </tr>
            <tr>
              <td>{t('ailleurs.pause.reglage')}</td>
              <td className="jr-secondaire">{t('ailleurs.pause.niveau')}</td>
              <td>
                <a className="jr-lien" href="/settings/engine">
                  {t('ailleurs.pause.lien')}
                </a>
              </td>
            </tr>
          </tbody>
        </table>
      </div>
    </div>
  );
}
