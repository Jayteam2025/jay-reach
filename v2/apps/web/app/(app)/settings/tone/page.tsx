import { getLocale, getTranslations } from 'next-intl/server';
import { EXEMPLE_MAX, lireReglages, lireTon, PART_EXPLORATION, SEUIL_MESURE, TON_REGLES_MAX, type Angle, type Famille } from '@jay-reach/core';
import { contexteCourant } from '../../../../lib/contexte';
import { FUSEAU_PAR_DEFAUT } from '../../../../lib/dates';
import { CarteExemplesAppris } from '../../../../components/reglages/ton/CarteExemplesAppris';
import { CarteExemplesOperateur } from '../../../../components/reglages/ton/CarteExemplesOperateur';
import { CarteMesures } from '../../../../components/reglages/ton/CarteMesures';
import { CarteRegles } from '../../../../components/reglages/ton/CarteRegles';
import { grouperMesures } from '../../../../components/reglages/ton/ton-affichage';

export const revalidate = 0;

const ANGLES: readonly Angle[] = ['post_reagi', 'titre', 'nomination', 'offre_emploi', 'entreprise', 'autre'];
const FAMILLES: readonly Famille[] = ['engageur', 'autre'];

/** Réglages › Ton des messages : exemples de l'opérateur, mesure par angle, exemples appris, règles de style. */
export default async function TonPage() {
  const t = await getTranslations('reglages.ton');
  const locale = await getLocale();
  const ctx = await contexteCourant();
  const [ton, reglages] = await Promise.all([lireTon(ctx), lireReglages(ctx)]);
  const peutModifier = ctx.role === 'admin' || ctx.role === 'owner';
  const fuseau = String(reglages.fuseau || FUSEAU_PAR_DEFAUT);
  const jour = new Intl.DateTimeFormat(locale, { day: 'numeric', month: 'long', timeZone: fuseau });

  const operateur = ton.exemples.filter((e) => e.origin === 'operator');
  const appris = ton.exemples.filter((e) => e.origin === 'learned');

  const erreurs = {
    forbidden: t('erreurs.forbidden'),
    // `max` passé en chaîne : ICU formaterait le nombre (« 1 000 »), le compteur voisin écrit « 1000 ».
    invalid: t('erreurs.invalid', { max: String(EXEMPLE_MAX) }),
    notFound: t('erreurs.notFound'),
    unknown: t('erreurs.unknown'),
  };
  // Le texte des règles a sa propre borne (`t()` remplit `{max}` ici ; `remplir` du composant n'a plus rien à faire).
  const erreursRegles = { ...erreurs, invalid: t('erreurs.invalid', { max: String(TON_REGLES_MAX) }) };

  const envoisParFamille = Object.fromEntries(
    FAMILLES.map((f) => [f, t('mesure.familleEnvois', { n: grouperMesures(ton.comptes, SEUIL_MESURE).find((g) => g.famille === f)?.envois ?? 0 })]),
  ) as Record<Famille, string>;

  return (
    <div className="jr-reglages-corps">
      <CarteExemplesOperateur
        exemples={operateur.map((e) => ({ id: e.id, body: e.body, actif: e.active }))}
        peutModifier={peutModifier}
        maxCaracteres={EXEMPLE_MAX}
        libelles={{
          titre: t('operateur.titre'),
          actifs: t('operateur.actifs', { n: operateur.filter((e) => e.active).length }),
          ajouter: t('operateur.ajouter'),
          aide: t('operateur.aide'),
          vide: t('operateur.vide'),
          modifier: t('operateur.modifier'),
          desactiver: t('operateur.desactiver'),
          reactiver: t('operateur.reactiver'),
          inactif: t('operateur.inactif'),
          champ: t('operateur.champ'),
          enregistrer: t('operateur.enregistrer'),
          annuler: t('operateur.annuler'),
          compteur: t.raw('operateur.compteur'),
          erreurs,
        }}
      />

      <CarteMesures
        comptes={ton.comptes}
        seuil={SEUIL_MESURE}
        libelles={{
          titre: t('mesure.titre'),
          sousTitre: t('mesure.sousTitre'),
          aide: t('mesure.aide', { seuil: SEUIL_MESURE, part: Math.round(PART_EXPLORATION * 100) }),
          vide: t('mesure.vide'),
          limite: t('mesure.limite'),
          colAngle: t('mesure.colAngle'),
          colEnvois: t('mesure.colEnvois'),
          colReponses: t('mesure.colReponses'),
          colTaux: t('mesure.colTaux'),
          taux: t.raw('mesure.taux'),
          nonMesure: t.raw('mesure.nonMesure'),
          envoisParFamille,
          familles: { engageur: t('mesure.familles.engageur'), autre: t('mesure.familles.autre') },
          angles: Object.fromEntries(ANGLES.map((a) => [a, t(`angles.${a}`)])) as Record<Angle, string>,
        }}
      />

      <CarteExemplesAppris
        exemples={appris.map((e) => ({
          id: e.id,
          body: e.body,
          actif: e.active,
          meta: t('appris.meta', {
            angle: e.angle ? t(`angles.${e.angle}`) : t('appris.sansAngle'),
            date: jour.format(new Date(e.createdAt)),
          }),
        }))}
        peutModifier={peutModifier}
        libelles={{
          titre: t('appris.titre'),
          sousTitre: t('appris.sousTitre'),
          aide: t('appris.aide'),
          vide: t('appris.vide'),
          actif: t('appris.actif'),
          inactif: t('appris.inactif'),
          desactiver: t('appris.desactiver'),
          reactiver: t('appris.reactiver'),
          erreurs,
        }}
      />

      <CarteRegles
        regles={ton.regles}
        peutModifier={peutModifier}
        maxCaracteres={TON_REGLES_MAX}
        libelles={{
          titre: t('regles.titre'),
          aide: t('regles.aide'),
          champ: t('regles.champ'),
          vide: t('regles.vide'),
          compteur: t.raw('regles.compteur'),
          enregistrer: t('regles.enregistrer'),
          enregistre: t('regles.enregistre'),
          erreurs: erreursRegles,
        }}
      />
    </div>
  );
}
