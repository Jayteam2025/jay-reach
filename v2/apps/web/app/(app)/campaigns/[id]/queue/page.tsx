import { notFound } from 'next/navigation';
import { getLocale, getTranslations } from 'next-intl/server';
import {
  apercuEnvoi,
  ErreurIntrouvable,
  LONGUEUR_MAX_RETOUCHE,
  lireReglages,
  listerFileDuJour,
  type EnvoiPrevu,
  type EtatEnvoi,
  normaliserLangue,
} from '@jay-reach/core';
import { contexteCourant } from '../../../../../lib/contexte';
import { FUSEAU_PAR_DEFAUT } from '../../../../../lib/dates';
import { etatAffichage } from '../../../../../lib/file-du-jour';
import { lireVueDEnsembleCourante } from '../../../../../lib/campagne';
import { natureDesCanaux } from '../../../../../lib/canaux-sequence';
import { Carte, EtatVide, Puce } from '../../../../../components/ui';
import { TableFileDuJour, TON_ETAT, type LigneTableFileDuJour } from '../../../../../components/campagne/TableFileDuJour';
import { TiroirRelecture, type TiroirRelectureLibelles } from '../../../../../components/campagne/TiroirRelecture';
import { lignesAttentesAcceptation, TableAttentesAcceptation } from '../../../../../components/campagne/TableAttentesAcceptation';

export const revalidate = 0;

const ETATS_CONNUS: readonly EtatEnvoi[] = [
  'scheduled',
  'pending_approval',
  'approved',
  'dispatched',
  'delivered',
  'failed',
  'blocked',
  'cancelled',
  'skipped',
];

/** Statuts pour lesquels le tiroir montre encore ses actions (R39, D6) : tout le reste affiche la ligne discrète. `approved` se relit et se retouche tant que le texte n'est pas figé. */
const STATUTS_A_RELIRE = new Set<EtatEnvoi>(['scheduled', 'pending_approval', 'approved']);

// F13 (décision 18/09) : compte sur l'état AFFICHÉ (`etatAffichage`, canal compris),
// jamais le statut brut — une action LinkedIn `dispatched` est un départ réel, elle
// doit tomber dans le même panier que les emails `delivered`, pas dans « remis ».
function compter(envois: readonly EnvoiPrevu[], etats: readonly EtatEnvoi[]): number {
  return envois.filter((e) => etats.includes(etatAffichage(e))).length;
}

/**
 * Construit les textes déjà composés du tiroir « Relire avant envoi » à
 * partir de l'aperçu (`apercuEnvoi`) et de l'éventuelle ligne de la file du
 * jour correspondante — pour l'heure, déjà formatée dans le fuseau de
 * l'organisation (même valeur que la colonne Heure de la table, R38/D1), et
 * pour l'état affiché (F13, décision 18/09) : `apercuEnvoi` ne renvoie que le
 * statut brut de la base (`ApercuEnvoi.statut`), sans canal — la ligne déjà
 * chargée pour la file du jour, elle, porte `envoye`/`livre` et permet de
 * calculer le même mot (« remis »/« parti ») que le badge de la table pour la
 * MÊME action. Repli sur le statut brut seulement si la ligne est introuvable
 * (lien vers une action hors de la file d'aujourd'hui).
 */
async function construireLibellesTiroir(
  t: Awaited<ReturnType<typeof getTranslations>>,
  apercu: Awaited<ReturnType<typeof apercuEnvoi>>,
  ligneDuJour: EnvoiPrevu | undefined,
): Promise<TiroirRelectureLibelles> {
  const etatEffectif: EtatEnvoi = ligneDuJour ? etatAffichage(ligneDuJour) : apercu.statut;
  const heureLibelle =
    ligneDuJour?.heure ??
    (apercu.heurePrevue
      ? new Intl.DateTimeFormat('fr-FR', { hour: '2-digit', minute: '2-digit', timeZone: FUSEAU_PAR_DEFAUT }).format(
          new Date(apercu.heurePrevue),
        )
      : null);

  const segments = [apercu.contactNom, apercu.contactPoste, apercu.contactEntreprise].filter(
    (v): v is string => Boolean(v),
  );
  if (heureLibelle) segments.push(t('file.drawer.scheduledFor', { heure: heureLibelle }));
  if (apercu.expediteur) segments.push(t('file.drawer.from', { expediteur: apercu.expediteur }));

  const pourquoi = apercu.pourquoi
    ? {
        titre: apercu.pourquoi.titre,
        detail: [apercu.pourquoi.detail, apercu.score != null ? t('file.drawer.scoreDetail', { n: apercu.score }) : null]
          .filter((v): v is string => Boolean(v))
          .join(' · '),
      }
    : null;

  // Un envoi bloqué faute d'accroche : l'opérateur écrit le message, il n'y a rien à « envoyer tel quel ».
  const blocageAccroche = apercu.statut === 'blocked' && apercu.retouchable;
  const premierPrenom = apercu.contactNom.split(' ')[0] ?? apercu.contactNom;

  // Le texte réellement ajouté à l'email est dans la langue du CONTACT, pas celle de l'opérateur.
  const mentionOrigine = apercu.mentionOrigine
    ? (await getTranslations({ locale: normaliserLangue(apercu.mentionOrigine.locale), namespace: 'mentionOrigine' }))('engageurLinkedin')
    : null;
  const longueurMax =
    apercu.retouchable && (apercu.canal === 'email' || apercu.canal === 'linkedin_message') ? LONGUEUR_MAX_RETOUCHE[apercu.canal] : null;

  return {
    titre: t('file.drawer.title'),
    fermer: t('file.drawer.close'),
    emailTitre: t('file.drawer.description', { canal: apercu.canal }),
    heureLibelle,
    statut: t(`file.status.${etatEffectif}`),
    statutTon: TON_ETAT[etatEffectif],
    score: apercu.score != null ? t('file.drawer.score', { n: apercu.score }) : null,
    sousTitre: segments.join(' · '),
    pourquoi,
    pourquoiTitre: t('file.drawer.why'),
    etape: t('file.drawer.step', { n: apercu.etapePosition, nom: t(`sequence.nomEtape.${apercu.etapeCode}`) }),
    avertissementVariables:
      apercu.variablesManquantes.length > 0
        ? t('file.drawer.missingVariables', { liste: apercu.variablesManquantes.join(', ') })
        : null,
    aide: blocageAccroche
      ? t('file.drawer.hintOpenerBlocked')
      : t('file.drawer.hint', { n: apercu.etapePosition, prenom: premierPrenom }),
    ecarter: t('file.actions.discard'),
    modifierLeTexte: t('file.drawer.editText'),
    envoyerTelQuel: t('file.drawer.sendAsIs'),
    modifiePour: t('file.drawer.editFor', { prenom: premierPrenom }),
    mentionOrigine,
    longueurMax,
    libelleTexte: t('file.drawer.textLabel'),
    annuler: t('file.drawer.cancel'),
    enregistrer: t('file.drawer.save'),
    enregistrerEtEnvoyer: t('file.drawer.saveAndSend'),
    revenirAuModele: t('file.drawer.revert'),
    texteEnregistre: t('file.drawer.saved'),
    texteModifie: t('file.textEdited'),
    blocageAccroche,
    dejaTraite: STATUTS_A_RELIRE.has(etatEffectif) || blocageAccroche
      ? null
      : t('file.drawer.alreadyProcessed', { statut: t(`file.drawer.notReviewable.${etatEffectif}`) }),
  };
}

export default async function CampagneFileDuJourPage({
  params,
  searchParams,
}: {
  params: Promise<{ id: string }>;
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  const { id } = await params;
  const ctx = await contexteCourant();
  const [t, sp, reglages, locale] = await Promise.all([getTranslations('campagne'), searchParams, lireReglages(ctx), getLocale()]);
  // Constat produit (18/09, tour de correction G4) : voir le commentaire équivalent dans
  // `contacts/page.tsx` — chargé une fois ici, jamais par ligne de `TableFileDuJour`.
  const enrichissementEnPause = Number(reglages.enrichissements_par_jour) <= 0;

  let resultat: Awaited<ReturnType<typeof listerFileDuJour>>;
  let vueCampagne: Awaited<ReturnType<typeof lireVueDEnsembleCourante>>;
  try {
    // La vue d'ensemble est déjà lue par le layout de campagne (mémoïsée pour ce rendu) : on n'y prend que les
    // canaux des étapes, pour dire ce que la campagne envoie quand la journée est vide.
    [resultat, vueCampagne] = await Promise.all([listerFileDuJour(ctx, { campagneId: id }), lireVueDEnsembleCourante(ctx, id)]);
  } catch (err) {
    if (err instanceof ErreurIntrouvable) notFound();
    throw err;
  }

  // Les deux sous-listes sont chacune déjà triées par heure croissante ;
  // fusionnées puis retriées sur la même clé pour obtenir l'ordre global de
  // la journée (prévus et partis mélangés, comme la file du jour les vit).
  const envois = [...resultat.partis, ...resultat.prevus].sort((a, b) => (a.heure ?? '').localeCompare(b.heure ?? ''));

  const lignes: LigneTableFileDuJour[] = envois.map((e) => ({
    ...e,
    etapeTexte: e.etape !== null ? t('file.step', { n: e.etape }) : null,
  }));

  // #183 : état courant, indépendant du jour affiché — dates dans le fuseau réglé de l'organisation.
  const attentes = lignesAttentesAcceptation(
    resultat.enAttenteAcceptation,
    { etape: (n) => t('file.step', { n }), sansInvitation: t('file.awaitingAcceptance.noInvitation') },
    locale,
    String(reglages.fuseau || FUSEAU_PAR_DEFAUT),
  );

  // La nature de ce qui part aujourd'hui (titre, tranches), et celle de la campagne entière (description) :
  // « 1 email prévu, répartis par SalesBlink » ne se dit pas d'une invitation LinkedIn.
  const natureCampagne = natureDesCanaux(vueCampagne.campagne.canauxEtapes);
  const natureDuJour = envois.length > 0 ? natureDesCanaux(envois.map((e) => e.canal)) : natureCampagne;

  const compteurs = {
    tous: envois.length,
    prevus: compter(envois, ['scheduled', 'approved']),
    aRelire: compter(envois, ['pending_approval']),
    remis: compter(envois, ['dispatched']),
    partis: compter(envois, ['delivered']),
    echoues: compter(envois, ['failed']),
    bloques: compter(envois, ['blocked']),
  };

  const brutRelire = Array.isArray(sp.relire) ? sp.relire[0] : sp.relire;
  let tiroir: {
    actionId: string;
    contactId: string | null;
    apercu: Awaited<ReturnType<typeof apercuEnvoi>>;
    libelles: TiroirRelectureLibelles;
  } | null = null;
  if (brutRelire) {
    try {
      const apercu = await apercuEnvoi(ctx, { actionId: brutRelire });
      const envoi = envois.find((e) => e.id === brutRelire);
      tiroir = {
        actionId: brutRelire,
        contactId: envoi?.contactId ?? null,
        apercu,
        libelles: await construireLibellesTiroir(t, apercu, envoi),
      };
    } catch (err) {
      if (!(err instanceof ErreurIntrouvable)) throw err;
      // Action introuvable (id invalide, hors organisation, supprimée entre
      // temps) : le paramètre est ignoré plutôt que de faire échouer la page.
    }
  }

  const etatLibelles = Object.fromEntries(ETATS_CONNUS.map((e) => [e, t(`file.status.${e}`)])) as Record<EtatEnvoi, string>;

  return (
    <section className="jr-contenu une-colonne">
      <div className="jr-section-entete">
        <div>
          <h2>{t('file.title', { n: compteurs.tous, nature: natureDuJour })}</h2>
          <p>{t('file.description', { nature: natureCampagne })}</p>
        </div>
      </div>

      <div className="jr-ligne-entre">
        <div className="jr-puces">
          <Puce ton="accent">{t('file.filters.all', { n: compteurs.tous })}</Puce>
          <Puce>{t('file.filters.scheduled', { n: compteurs.prevus })}</Puce>
          <Puce>{t('file.filters.toReview', { n: compteurs.aRelire })}</Puce>
          <Puce>{t('file.filters.dispatched', { n: compteurs.remis })}</Puce>
          <Puce>{t('file.filters.delivered', { n: compteurs.partis })}</Puce>
          <Puce>{t('file.filters.failed', { n: compteurs.echoues })}</Puce>
          <Puce>{t('file.filters.blocked', { n: compteurs.bloques })}</Puce>
        </div>
      </div>

      {lignes.length === 0 ? (
        <EtatVide titre={t('file.empty.title')} texte={t('file.empty.text')} />
      ) : (
        <Carte>
          <TableFileDuJour
            envois={lignes}
            organisationId={ctx.organisationId}
            campagneId={id}
            libelles={{
              colonneHeure: t('file.columns.time'),
              colonneContact: t('file.columns.contact'),
              colonneEtape: t('file.columns.stepAndSubject'),
              colonneDepuis: t('file.columns.from'),
              colonneEtat: t('file.columns.status'),
              groupeCompte: (n: number, nature: string) => t('file.group.count', { n, nature }),
              etat: etatLibelles,
              livraisonEnAttente: t('file.pendingDelivery'),
              relire: t('file.actions.review'),
              texteModifie: t('file.textEdited'),
              reporter: t('file.actions.postpone'),
              ecarter: t('file.actions.discard'),
              reessayer: t('file.actions.retry'),
              chercherEmail: t('file.actions.findEmail'),
              postARelire: t('file.blockedPostToReview'),
              relirePost: t('file.actions.reviewPost'),
              accrocheEnAttente: t('file.blockedOpenerPending'),
              accrocheManquante: t('file.blockedOpenerMissing'),
              retoucher: t('file.actions.retouch'),
              lienLinkedin: (nom: string) => t('common.linkedinProfile', { nom }),
              coutChercherEmail: t('contacts.actions.enrichCost'),
              aucunePlaceholder: '—',
            }}
            raisonEnrichissementIndisponible={enrichissementEnPause ? t('contacts.actions.enrichPaused') : null}
          />
        </Carte>
      )}

      <TableAttentesAcceptation
        attentes={attentes}
        campagneId={id}
        libelles={{
          titre: t('file.awaitingAcceptance.title', { n: attentes.length }),
          explication: t('file.awaitingAcceptance.explanation'),
          colonneContact: t('file.columns.contact'),
          colonneEtape: t('file.awaitingAcceptance.columns.step'),
          colonneInvitation: t('file.awaitingAcceptance.columns.invitation'),
          colonneLimite: t('file.awaitingAcceptance.columns.deadline'),
          ecarter: t('file.actions.discard'),
          lienLinkedin: (nom: string) => t('common.linkedinProfile', { nom }),
        }}
      />

      {tiroir && (
        <TiroirRelecture
          key={tiroir.actionId}
          actionId={tiroir.actionId}
          contactId={tiroir.contactId}
          campagneId={id}
          organisationId={ctx.organisationId}
          apercu={tiroir.apercu}
          libelles={tiroir.libelles}
        />
      )}
    </section>
  );
}
