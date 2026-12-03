'use client';

import { useState, useTransition } from 'react';
import { useRouter } from 'next/navigation';
import { useTranslations } from 'next-intl';
import type { CampaignStatus, TypeSource } from '@jay-reach/core';
import { Bouton, Champ, Tiroir, TuileLogo } from '../ui';
import { actionCreerSource, actionLancerPassageCampagne, actionModifierSourceCampagne } from '../../app/actions/sources';
import { collecteServeurDisponible, etatCollecteMaintenant } from './collecte-maintenant';
import {
  ChampsSourceLinkedIn,
  construireConfigLinkedIn,
  minCommerciauxInvalide,
  etatChampsLinkedInDepuisConfig,
  type EtatChampsLinkedIn,
  type PersonaChoix,
  type TypeLinkedIn,
} from './ChampsSourceLinkedIn';

// Ré-exporté : les appelants existants (`page.tsx`) importaient `TypeLinkedIn`
// depuis ce fichier avant que le type ne déménage vers `ChampsSourceLinkedIn`
// (tour de correction 1, R57) — pas de raison de leur faire changer d'import
// pour un déplacement purement interne.
export type { TypeLinkedIn };

export interface SourceLinkedInExistante {
  readonly id: string;
  readonly nom: string;
  readonly config: Record<string, unknown>;
  readonly schedule: string;
  /** Interrupteur de la source : une source en pause ne se collecte pas à la demande. */
  readonly active: boolean;
}

export interface TiroirSourceLinkedInProps {
  readonly campagneId: string;
  readonly providerId: TypeLinkedIn;
  readonly source: SourceLinkedInExistante | null;
  /** Personas de la campagne ; plusieurs → le persona de la source est à choisir. */
  readonly personas?: readonly PersonaChoix[];
  /** Statut de la campagne de l'écran : décide du bandeau de brouillon et du bouton « Collecter maintenant ». */
  readonly statutCampagne: CampaignStatus;
}

const CLE_TITRE: Record<TypeLinkedIn, string> = {
  linkedin_post_engagers: 'menu.linkedinPostEngagers.title',
  linkedin_competitor_posts: 'menu.linkedinCompetitorPosts.title',
  linkedin_creator_posts: 'menu.linkedinCreatorPosts.title',
  linkedin_keywords: 'menu.linkedinKeywords.title',
  linkedin_job_change: 'menu.linkedinJobChange.title',
};

/**
 * Tiroir des types LinkedIn (maquette `tiroir-source-linkedin.html`) : les cinq sont
 * collectés par le serveur et portent le bouton « Collecter maintenant » et,
 * sur une campagne en brouillon, le bandeau qui dit que rien ne partira avant
 * le lancement. L'avertissement « en attente du canal » ne sert plus qu'à un type
 * pas encore branché (`collecteImplementee`, `packages/core/src/fonctions/sources.ts`).
 * Un seul sous-formulaire à
 * la fois (le type vient du menu qui a ouvert ce tiroir), pas d'onglets
 * internes pour prévisualiser les quatre variantes comme la maquette.
 *
 * Champs propres au sous-type + construction de la `config` : partagés avec
 * l'assistant de création de campagne via `ChampsSourceLinkedIn` (tâche 14,
 * R57 — ni tiroir ni tour de correction n'a de raison de diverger sur ce
 * qu'attend `configLinkedIn*`). Ce fichier garde son propre nom de source, sa
 * cadence et son appel serveur (`actionCreerSource`/`actionModifierSourceCampagne`).
 */
export function TiroirSourceLinkedIn({ campagneId, providerId, source, personas = [], statutCampagne }: TiroirSourceLinkedInProps) {
  const t = useTranslations('campagne.sources');
  const router = useRouter();
  const [pending, startTransition] = useTransition();
  const [erreur, setErreur] = useState<string | null>(null);
  const [collecteDemandee, setCollecteDemandee] = useState(false);

  const [nom, setNom] = useState(source?.nom ?? '');
  const [schedule, setSchedule] = useState(source?.schedule ?? 'every 24h');
  const [etat, setEtat] = useState<EtatChampsLinkedIn>(() => etatChampsLinkedInDepuisConfig(source?.config ?? {}));

  function fermer() {
    router.push('?', { scroll: false });
  }

  function modifierEtat(patch: Partial<EtatChampsLinkedIn>) {
    setEtat((precedent) => ({ ...precedent, ...patch }));
  }

  function enregistrer() {
    setErreur(null);
    if (providerId === 'linkedin_post_engagers' && personas.length > 1 && !etat.personaId) {
      setErreur(t('drawer.personaRequis'));
      return;
    }
    if (minCommerciauxInvalide(etat.minCommerciaux)) {
      setErreur(t('drawer.sizeMinSalesInvalid'));
      return;
    }
    const config = construireConfigLinkedIn(providerId, etat);
    startTransition(async () => {
      const res = source
        ? await actionModifierSourceCampagne(campagneId, {
            sourceId: source.id,
            nom,
            config,
            schedule,
          })
        : await actionCreerSource(campagneId, {
            providerId: providerId as TypeSource,
            nom,
            config,
            schedule,
          });
      if (res.ok) {
        fermer();
      } else {
        setErreur(res.issues?.join(' ') ?? res.error);
      }
    });
  }

  /**
   * Cette source est-elle collectée par le serveur ?
   *
   * La condition portait le seul `linkedin_post_engagers`. Une source « posts d'un concurrent »
   * n'avait donc PAS de bouton « Collecter maintenant », et recevait en prime le bandeau « la
   * lecture des profils démarrera dès que le canal sera actif » — alors que le canal est actif et
   * que sa collecte est livrée. Deux mensonges, et aucun moyen de lancer un passage à la main.
   */
  const collecteServeur = collecteServeurDisponible(providerId);
  const collecte = etatCollecteMaintenant(statutCampagne, source);

  function collecterMaintenant() {
    if (!source) return;
    setErreur(null);
    setCollecteDemandee(false);
    startTransition(async () => {
      const res = await actionLancerPassageCampagne(campagneId, source.id);
      if (res.ok) setCollecteDemandee(true);
      else setErreur(res.error);
    });
  }

  return (
    <Tiroir
      ouvert
      onFermer={fermer}
      libelleFermer={t('drawer.close')}
      titre={t(CLE_TITRE[providerId])}
      icone={<TuileLogo marque="linkedin" taille="grande" />}
      pied={
        <>
          <span />
          <Bouton variante="principal" onClick={enregistrer} disabled={pending}>
            {source ? t('drawer.save') : t('drawer.create')}
          </Bouton>
        </>
      }
    >
      <div className="jr-formulaire">
        {!collecteServeur && <div className="jr-bandeau attention">{t('drawer.linkedinPending')}</div>}
        {collecteServeur && collecte.bandeauBrouillon && <div className="jr-bandeau attention">{t('drawer.brouillon')}</div>}
        <Champ libelle={t('drawer.name')}>
          <input value={nom} onChange={(e) => setNom(e.target.value)} />
        </Champ>

        <ChampsSourceLinkedIn
          providerId={providerId}
          etat={etat}
          onChange={modifierEtat}
          personas={personas}
          libelles={{
            postUrl: t('drawer.postUrl'),
            keepPeople: t('drawer.keepPeople'),
            commented: t('drawer.commented'),
            reacted: t('drawer.reacted'),
            postOneCampaign: t('drawer.postOneCampaign'),
            competitorPages: t('drawer.competitorPages'),
            competitorPagesHint: t('drawer.competitorPagesHint'),
            creatorProfiles: t('drawer.creatorProfiles'),
            creatorProfilesHint: t('drawer.creatorProfilesHint'),
            topics: t('drawer.topics'),
            topicsHint: t('drawer.topicsHint'),
            jobChangeHint: t('drawer.jobChangeHint'),
            excludedTitles: t('drawer.excludedTitles'),
            excludedTitlesHint: t('drawer.excludedTitlesHint'),
            requiredTitles: t('drawer.requiredTitles'),
            requiredTitlesHint: t('drawer.requiredTitlesHint'),
            taille: {
              titre: t('drawer.sizeTitle'),
              categories: {
                tpe: t('drawer.sizeTpe'),
                pme: t('drawer.sizePme'),
                eti: t('drawer.sizeEti'),
                grand_compte: t('drawer.sizeGrandCompte'),
              },
              minCommerciaux: t('drawer.sizeMinSales'),
              minCommerciauxInvalide: t('drawer.sizeMinSalesInvalid'),
              aide: t('drawer.sizeHint'),
            },
            persona: t('drawer.persona'),
            personaChoisir: t('drawer.personaChoisir'),
          }}
        />

        <Champ libelle={t('drawer.schedule')}>
          <select value={schedule} onChange={(e) => setSchedule(e.target.value)}>
            <option value="every 24h">{t('card.everyNHours', { n: 24 })}</option>
            <option value="every 48h">{t('card.everyNHours', { n: 48 })}</option>
          </select>
        </Champ>
        {collecteServeur && (
          <div>
            <Bouton onClick={collecterMaintenant} disabled={pending || !collecte.actif}>
              {t('drawer.collectNow')}
            </Bouton>
            <p className="jr-aide" style={{ marginTop: 9 }}>
              {collecteDemandee ? t('drawer.collectRequested') : collecte.cleAide ? t(`drawer.${collecte.cleAide}`) : null}
            </p>
          </div>
        )}
        {erreur && (
          <div className="jr-notification erreur" role="alert">
            {erreur}
          </div>
        )}
      </div>
    </Tiroir>
  );
}
