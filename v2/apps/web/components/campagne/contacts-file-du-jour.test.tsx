import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import type { EnvoiPrevu, EtatEnvoi, StatutContactCampagne } from '@jay-reach/core';
import { TableContacts, type LigneTableContacts, type TableContactsLibelles } from './TableContacts';
import { FiltresStatuts } from './FiltresStatuts';
import { grouperParHeure, intituleTrancheHoraire, TableFileDuJour, type LigneTableFileDuJour, type TableFileDuJourLibelles } from './TableFileDuJour';

const STATUT_LIBELLES: Record<StatutContactCampagne, string> = {
  a_contacter: 'À contacter',
  en_verification: 'Adresse en vérification',
  sans_email: 'Sans email',
  en_pause: 'En pause',
  en_sequence: 'En séquence',
  a_repondu: 'A répondu',
  interesse: 'Intéressé',
  ecarte: 'Écarté',
  en_attente_coordonnee: 'En attente d’une coordonnée',
  termine: 'Terminé',
  rebond: 'Rebond',
  ne_plus_contacter: 'Ne plus contacter',
};

const LIBELLES: TableContactsLibelles = {
  colonneContact: 'Contact',
  colonnePourquoi: 'Pourquoi lui',
  colonneScore: 'Score',
  colonneExplication: 'Pourquoi ce score',
  colonneEmail: 'Email',
  colonneEtape: 'Étape',
  colonneCampagne: 'Campagne',
  colonneAction: '',
  emailVerifie: 'Vérifié',
  emailATrouver: 'À trouver',
  taille: { tpe: 'TPE (estimée)', pme: 'PME (estimée)', eti: 'ETI (estimée)', grand_compte: 'Grand compte (estimé)' },
  trancheTaille: (min, max) => (max === null ? `${min} employés et plus` : `${min}-${max} employés`),
  sansEtape: 'à contacter',
  statut: STATUT_LIBELLES,
  chercherEmail: "Chercher l'email",
  coutChercherEmail: '1 crédit',
  ecarter: 'Écarter',
  reprendre: 'Reprendre',
  ouvrirFiche: 'Fiche',
  lienLinkedin: (nom) => `Profil LinkedIn de ${nom}, nouvel onglet`,
  vide: 'Aucun contact pour ce filtre.',
};

function ligne(overrides: Partial<LigneTableContacts> = {}): LigneTableContacts {
  return {
    signalId: 'sig-1',
    contactId: 'contact-1',
    categorieTaille: null,
    trancheTaille: null,
    nom: 'Julien Fabre',
    poste: 'Chef des ventes',
    entreprise: 'Maison Verdier',
    email: null,
    emailStatut: null,
    verificationEnCours: false,
    statut: 'sans_email',
    etape: null,
    etapeTexte: null,
    score: null,
    pourquoi: null,
    explication: null,
    inscriptionId: null,
    motifPause: null,
    repriseLe: null,
    prochainMessageLe: null,
    intitulePosteListe: null,
    motifPauseAffiche: null,
    prochainMessageAffiche: null,
    linkedinUrl: null,
    ...overrides,
  };
}

describe('TableContacts', () => {
  it('campagne à sources : la colonne « Pourquoi ce score » montre l’explication', () => {
    const html = renderToStaticMarkup(
      <TableContacts
        lignes={[ligne({ score: 88, explication: 'A commenté le post sur le CRM' })]}
        colonnes="campagne"
        organisationId="org-1"
        campagneId="camp-1"
        libelles={LIBELLES}
      />,
    );
    expect(html).toContain('Pourquoi ce score');
    expect(html).toContain('A commenté le post sur le CRM');
  });

  it('campagne à liste (colonne de poste) : pas de colonne d’explication', () => {
    const html = renderToStaticMarkup(
      <TableContacts
        lignes={[ligne({ explication: 'A commenté le post sur le CRM' })]}
        colonnes="campagne"
        organisationId="org-1"
        campagneId="camp-1"
        libelles={LIBELLES}
        posteListe={{ trouve: true, titre: 'Intitulé de poste' }}
      />,
    );
    expect(html).not.toContain('Pourquoi ce score');
    expect(html).not.toContain('A commenté le post sur le CRM');
  });

  it('ligne « Sans email » -> bouton « Chercher l’email » avec le coût', () => {
    const html = renderToStaticMarkup(
      <TableContacts
        lignes={[ligne({ statut: 'sans_email', email: null })]}
        colonnes="campagne"
        organisationId="org-1"
        campagneId="camp-1"
        libelles={LIBELLES}
      />,
    );
    expect(html).toContain("Chercher l&#x27;email");
    expect(html).toContain('1 crédit');
    // Pas de puce d'email « Vérifié » sur cette ligne (email absent).
    expect(html).not.toContain('Vérifié');
  });

  // Constat produit (18/09, tour de correction G4) : le plafond à 0 est voulu (JB a débranché
  // l'enrichissement), donc jamais annoncé avant le clic sur cet écran — le bouton doit
  // rester visible mais désactivé, la raison lisible dessous, plutôt qu'un échec après coup.
  it('ligne « Sans email », enrichissement en pause -> bouton désactivé avec la raison, pas le coût', () => {
    const html = renderToStaticMarkup(
      <TableContacts
        lignes={[ligne({ statut: 'sans_email', email: null })]}
        colonnes="campagne"
        organisationId="org-1"
        campagneId="camp-1"
        libelles={LIBELLES}
        raisonEnrichissementIndisponible="Enrichissement en pause (plafond à 0) — à relever dans Fournisseurs."
      />,
    );
    expect(html).toContain('disabled');
    expect(html).toContain('jr-tache-aide');
    expect(html).toContain('Enrichissement en pause (plafond à 0)');
    expect(html).not.toContain('1 crédit');
  });

  it('ligne « A répondu » -> puce de ton bon', () => {
    const html = renderToStaticMarkup(
      <TableContacts
        lignes={[
          ligne({
            statut: 'a_repondu',
            email: 'karim@example.com',
            etape: 1,
            etapeTexte: 'Étape 2',
          }),
        ]}
        colonnes="campagne"
        organisationId="org-1"
        campagneId="camp-1"
        libelles={LIBELLES}
      />,
    );
    expect(html).toContain('jr-puce bon');
    expect(html).toContain('A répondu');
    // Email connu -> puce « Vérifié », jamais le bouton d'enrichissement.
    expect(html).toContain('Vérifié');
    expect(html).not.toContain("Chercher l&#x27;email");
  });

  // T29, partie B : une ligne `en_pause` montre la puce, le motif et le
  // bouton Reprendre — jamais l'une des autres actions.
  it('ligne « En pause » -> puce, motif du dessous et bouton Reprendre', () => {
    const html = renderToStaticMarkup(
      <TableContacts
        lignes={[
          ligne({
            statut: 'en_pause',
            email: 'sami@example.com',
            inscriptionId: 'enr-1',
            motifPause: 'email_gate:bouncer_invalid',
            motifPauseAffiche: { texte: 'Email jugé non délivrable', title: null },
          }),
        ]}
        colonnes="campagne"
        organisationId="org-1"
        campagneId="camp-1"
        libelles={LIBELLES}
      />,
    );
    expect(html).toContain('jr-puce attention');
    expect(html).toContain('En pause');
    expect(html).toContain('Email jugé non délivrable');
    expect(html).toContain('Reprendre');
    expect(html).not.toContain('Écarter');
    expect(html).not.toContain("Chercher l&#x27;email");
  });

  // F11 : la copie ne distingue plus une pause d'absence des autres pauses — le bouton dit
  // toujours « Reprendre » (rougirait si la clé `resumeNow`/le libellé distinct revenait).
  it('ligne « En pause » (absence) -> bouton « Reprendre », jamais « Reprendre maintenant »', () => {
    const html = renderToStaticMarkup(
      <TableContacts
        lignes={[
          ligne({
            statut: 'en_pause',
            email: 'lea@example.com',
            inscriptionId: 'enr-2',
            motifPause: 'absence',
            motifPauseAffiche: { texte: 'Absent', title: null },
          }),
        ]}
        colonnes="campagne"
        organisationId="org-1"
        campagneId="camp-1"
        libelles={LIBELLES}
      />,
    );
    expect(html).toContain('Reprendre');
    expect(html).not.toContain('Reprendre maintenant');
  });

  // F11 : une inscription active dont le prochain envoi est daté annonce cette date, sous la
  // puce de statut — rougirait si `prochainMessageAffiche` cessait d'être rendu.
  it('ligne « En séquence » avec une échéance -> puce et date du prochain message', () => {
    const html = renderToStaticMarkup(
      <TableContacts
        lignes={[
          ligne({
            statut: 'en_sequence',
            email: 'yanis@example.com',
            inscriptionId: 'enr-3',
            prochainMessageAffiche: 'Prochain message le 28 septembre',
          }),
        ]}
        colonnes="campagne"
        organisationId="org-1"
        campagneId="camp-1"
        libelles={LIBELLES}
      />,
    );
    expect(html).toContain('En séquence');
    expect(html).toContain('Prochain message le 28 septembre');
  });

  it('ligne « En séquence » sans échéance connue -> pas de ligne de prochain message', () => {
    const html = renderToStaticMarkup(
      <TableContacts
        lignes={[ligne({ statut: 'en_sequence', email: 'yanis@example.com', inscriptionId: 'enr-3' })]}
        colonnes="campagne"
        organisationId="org-1"
        campagneId="camp-1"
        libelles={LIBELLES}
      />,
    );
    expect(html).toContain('En séquence');
    expect(html).not.toContain('Prochain message');
  });

  it('ligne « À contacter » -> bouton Écarter (pas encore d’inscription active)', () => {
    const html = renderToStaticMarkup(
      <TableContacts
        lignes={[ligne({ statut: 'a_contacter', email: 'antoine@example.com' })]}
        colonnes="campagne"
        organisationId="org-1"
        campagneId="camp-1"
        libelles={LIBELLES}
      />,
    );
    expect(html).toContain('Écarter');
  });

  it('variante `global` ajoute la colonne Campagne', () => {
    const html = renderToStaticMarkup(
      <TableContacts
        lignes={[ligne({ statut: 'termine', email: 'x@example.com', campagneNom: 'Directeur commercial' })]}
        colonnes="global"
        organisationId="org-1"
        libelles={LIBELLES}
      />,
    );
    expect(html).toContain('Directeur commercial');
    expect(html).toContain('>Campagne<');
  });

  it('variante `campagne` ne montre pas la colonne Campagne', () => {
    const html = renderToStaticMarkup(
      <TableContacts
        lignes={[ligne({ statut: 'termine', email: 'x@example.com' })]}
        colonnes="campagne"
        organisationId="org-1"
        campagneId="camp-1"
        libelles={LIBELLES}
      />,
    );
    expect(html).not.toContain('>Campagne<');
  });

  it('le nom du contact est un lien vers ?contact=<id>', () => {
    const html = renderToStaticMarkup(
      <TableContacts
        lignes={[ligne({ statut: 'termine', email: 'x@example.com', contactId: 'contact-42' })]}
        colonnes="campagne"
        organisationId="org-1"
        campagneId="camp-1"
        libelles={LIBELLES}
      />,
    );
    expect(html).toContain('href="?contact=contact-42"');
  });

  it('un contact avec une URL LinkedIn : le nom ouvre le profil, la fiche passe par le bouton Fiche', () => {
    const html = renderToStaticMarkup(
      <TableContacts
        lignes={[ligne({ contactId: 'contact-7', linkedinUrl: 'https://www.linkedin.com/in/exemple-fictif' })]}
        colonnes="campagne"
        organisationId="org-1"
        campagneId="camp-1"
        libelles={LIBELLES}
      />,
    );
    expect(html).toContain('href="https://www.linkedin.com/in/exemple-fictif"');
    expect(html).toContain('target="_blank"');
    expect(html).toContain('rel="noopener noreferrer"');
    expect(html).toContain('jr-ico-li');
    expect(html).toContain('Profil LinkedIn de Julien Fabre, nouvel onglet');
    expect(html).toContain('href="?contact=contact-7"');
    expect(html).toContain('>Fiche<');
  });

  it('un contact sans URL LinkedIn : aucun lien externe, le nom est affiché', () => {
    const html = renderToStaticMarkup(
      <TableContacts
        lignes={[ligne({ linkedinUrl: null })]}
        colonnes="campagne"
        organisationId="org-1"
        campagneId="camp-1"
        libelles={LIBELLES}
      />,
    );
    expect(html).not.toContain('linkedin.com');
    expect(html).not.toContain('href="null"');
    expect(html).toContain('Julien Fabre');
  });

  it('affiche pourquoi et le score, tiret si absents (R33, R36)', () => {
    const html = renderToStaticMarkup(
      <TableContacts
        lignes={[
          ligne({ statut: 'a_repondu', email: 'x@example.com', score: 88, pourquoi: 'A commenté un post récent' }),
          ligne({
            statut: 'a_contacter',
            email: 'y@example.com',
            score: null,
            pourquoi: null,
            signalId: null,
            contactId: 'contact-2',
          }),
        ]}
        colonnes="campagne"
        organisationId="org-1"
        campagneId="camp-1"
        libelles={LIBELLES}
      />,
    );
    expect(html).toContain('A commenté un post récent');
    expect(html).toContain('88');
    expect(html).toContain('—');
  });

  it('« sans email » sans signal (R36, inscription sans signal) ne montre pas le bouton d’enrichissement', () => {
    const html = renderToStaticMarkup(
      <TableContacts
        lignes={[ligne({ statut: 'sans_email', email: null, signalId: null })]}
        colonnes="campagne"
        organisationId="org-1"
        campagneId="camp-1"
        libelles={LIBELLES}
      />,
    );
    expect(html).not.toContain("Chercher l&#x27;email");
    expect(html).toContain('Sans email');
  });

  it('aucune ligne -> le texte vide fourni par l’appelant', () => {
    const html = renderToStaticMarkup(
      <TableContacts lignes={[]} colonnes="campagne" organisationId="org-1" campagneId="camp-1" libelles={LIBELLES} />,
    );
    expect(html).toContain('Aucun contact pour ce filtre.');
  });

  describe('point 2 (issue #120) : `posteListe`, campagne à liste', () => {
    it('sans `posteListe` (campagne à sources) : colonnes « Pourquoi lui »/« Score » inchangées', () => {
      const html = renderToStaticMarkup(
        <TableContacts
          lignes={[ligne({ pourquoi: 'A commenté un post récent', score: 88 })]}
          colonnes="campagne"
          organisationId="org-1"
          campagneId="camp-1"
          libelles={LIBELLES}
        />,
      );
      expect(html).toContain('Pourquoi lui');
      expect(html).toContain('Score');
      expect(html).toContain('A commenté un post récent');
      expect(html).toContain('88');
    });

    it('`posteListe.trouve` à `true` : une seule colonne remplace « Pourquoi lui »/« Score », valeur `intitulePosteListe`', () => {
      const html = renderToStaticMarkup(
        <TableContacts
          lignes={[ligne({ pourquoi: null, score: null, intitulePosteListe: 'Responsable RH' })]}
          colonnes="campagne"
          organisationId="org-1"
          campagneId="camp-1"
          posteListe={{ trouve: true, titre: 'Intitulé de poste' }}
          libelles={LIBELLES}
        />,
      );
      expect(html).not.toContain('Pourquoi lui');
      expect(html).not.toContain('>Score<');
      expect(html).toContain('Intitulé de poste');
      expect(html).toContain('Responsable RH');
    });

    it('point 3 (revue F5) : la colonne posteListe est calée comme `pourquoi` (largeur compressible + ellipse), sans réduire sa taille de police', () => {
      const html = renderToStaticMarkup(
        <TableContacts
          lignes={[ligne({ pourquoi: null, score: null, intitulePosteListe: 'Responsable régional des ventes grands comptes' })]}
          colonnes="campagne"
          organisationId="org-1"
          campagneId="camp-1"
          posteListe={{ trouve: true, titre: 'Intitulé de poste' }}
          libelles={LIBELLES}
        />,
      );
      // Même calage que `pourquoi` (largeur cible + `largeurMax: '0'`, tour de correction F6, point
      // 25 bis) : sans lui, un intitulé long forcerait la largeur minimale de toute la table.
      expect(html).toContain('max-width:0');
      // Ellipse posée, mais SANS `jr-petit` : l'intitulé de poste est une donnée principale, pas une
      // justification, il garde sa taille de police normale (contrairement à `pourquoi`).
      expect(html).toContain(
        '<span class="jr-tronque" title="Responsable régional des ventes grands comptes">Responsable régional des ventes grands comptes</span>',
      );
      expect(html).not.toContain('jr-petit');
    });

    it('`posteListe.trouve` à `false` : « Pourquoi lui »/« Score » masquées, sans remplacement', () => {
      const html = renderToStaticMarkup(
        <TableContacts
          lignes={[ligne({ pourquoi: null, score: null })]}
          colonnes="campagne"
          organisationId="org-1"
          campagneId="camp-1"
          posteListe={{ trouve: false, titre: 'Intitulé de poste' }}
          libelles={LIBELLES}
        />,
      );
      expect(html).not.toContain('Pourquoi lui');
      expect(html).not.toContain('>Score<');
      expect(html).not.toContain('Intitulé de poste');
    });
  });
});

describe('FiltresStatuts', () => {
  it('rend une puce par statut avec son compteur, et « Tous » en tête', () => {
    const compteurs = {
      tous: 3,
      a_contacter: 1,
      en_verification: 0,
      sans_email: 0,
      en_pause: 0,
      en_sequence: 1,
      a_repondu: 1,
      interesse: 0,
      ecarte: 0,
      en_attente_coordonnee: 0,
      termine: 0,
      rebond: 0,
      ne_plus_contacter: 0,
    };
    const html = renderToStaticMarkup(
      <FiltresStatuts
        base="/campaigns/camp-1/contacts"
        compteurs={compteurs}
        filtreActif="tous"
        libelles={{ tous: 'Tous', ...STATUT_LIBELLES }}
      />,
    );
    expect(html).toContain('href="/campaigns/camp-1/contacts"');
    expect(html).toContain('href="/campaigns/camp-1/contacts?filtre=en_sequence"');
    expect(html).toContain('jr-puce accent');
  });

  it('préserve la recherche `q` en changeant de filtre', () => {
    const compteurs = {
      tous: 1,
      a_contacter: 1,
      en_verification: 0,
      sans_email: 0,
      en_pause: 0,
      en_sequence: 0,
      a_repondu: 0,
      interesse: 0,
      ecarte: 0,
      en_attente_coordonnee: 0,
      termine: 0,
      rebond: 0,
      ne_plus_contacter: 0,
    };
    const html = renderToStaticMarkup(
      <FiltresStatuts
        base="/campaigns/camp-1/contacts"
        compteurs={compteurs}
        filtreActif="tous"
        recherche="karim"
        libelles={{ tous: 'Tous', ...STATUT_LIBELLES }}
      />,
    );
    expect(html).toContain('href="/campaigns/camp-1/contacts?filtre=a_contacter&amp;q=karim"');
  });
});

function envoi(overrides: Partial<LigneTableFileDuJour> = {}): LigneTableFileDuJour {
  return {
    id: 'a1',
    heure: '09:04',
    envoye: true,
    livre: true,
    contactNom: 'Claire Moreau',
    etape: 0,
    campagneNom: 'Directeur commercial',
    expediteur: 'm.rousseau@example.com',
    canal: 'email',
    etapeTexte: 'Étape 1',
    linkedinUrl: null,
    ...overrides,
  };
}

const ETAT_LIBELLES: Record<EtatEnvoi, string> = {
  scheduled: 'Prévu',
  pending_approval: 'À relire',
  approved: 'Prévu',
  dispatched: 'Remis',
  delivered: 'Livré',
  failed: 'Échoué',
  blocked: 'Bloqué',
  cancelled: 'Annulé',
  skipped: 'Annulé',
};

const FILE_LIBELLES: TableFileDuJourLibelles = {
  colonneHeure: 'Heure',
  colonneContact: 'Contact',
  colonneEtape: 'Étape et objet',
  colonneDepuis: 'Depuis',
  colonneEtat: 'État',
  groupeCompte: (n) => `${n} email${n > 1 ? 's' : ''}`,
  etat: ETAT_LIBELLES,
  livraisonEnAttente: 'livraison en attente',
  relire: 'Relire',
  texteModifie: 'Texte modifié',
  reporter: 'Reporter',
  ecarter: 'Écarter',
  reessayer: 'Réessayer',
  chercherEmail: "Chercher l'email",
  coutChercherEmail: '1 crédit',
  aucunePlaceholder: '—',
  postARelire: 'Ce message nomme un post que personne n’a relu.',
  relirePost: 'Relire le post',
  accrocheEnAttente: 'L’accroche IA est en cours d’écriture.',
  accrocheManquante: 'Aucune accroche n’a pu être écrite pour cette personne.',
  retoucher: 'Retoucher',
  lienLinkedin: (nom) => `Profil LinkedIn de ${nom}, nouvel onglet`,
};

describe('TableFileDuJour', () => {
  const rendre = (e: Partial<EnvoiPrevu>) =>
    renderToStaticMarkup(
      <TableFileDuJour envois={[envoi({ id: 'a1', etatDetaille: 'blocked', contactId: 'contact-1', ...e })]} organisationId="org-1" campagneId="camp-1" libelles={FILE_LIBELLES} />,
    );

  it('une action qui attend son accroche se dit, sans code brut', () => {
    const html = rendre({ raisonEchec: 'accroche_en_attente' });
    expect(html).toContain('L’accroche IA est en cours d’écriture.');
    expect(html).not.toContain('accroche_en_attente');
    expect(html).not.toContain('Retoucher');
  });

  it('missing_variable dû à l’accroche se dit, et une ligne retouchable offre Retoucher vers le tiroir', () => {
    const html = rendre({ raisonEchec: 'missing_variable', accrocheManquante: true, retouchable: true });
    expect(html).toContain('Aucune accroche n’a pu être écrite pour cette personne.');
    expect(html).not.toContain('missing_variable');
    expect(html).toContain('href="?relire=a1"');
    expect(html).toContain('Retoucher');
  });

  it('missing_variable d’un prénom manquant reste brut et sans Retoucher', () => {
    const html = rendre({ raisonEchec: 'missing_variable', accrocheManquante: false, retouchable: false });
    expect(html).toContain('missing_variable');
    expect(html).not.toContain('Retoucher');
  });

  it('une ligne en échec affiche le bouton Réessayer (E3)', () => {
    const html = renderToStaticMarkup(
      <TableFileDuJour
        envois={[envoi({ id: 'a1', etatDetaille: 'failed', raisonEchec: 'boîte refusée (550)', contactId: 'contact-1' })]}
        organisationId="org-1"
        campagneId="camp-1"
        libelles={FILE_LIBELLES}
      />,
    );
    expect(html).toContain('Réessayer');
    expect(html).toContain('Écarter');
    expect(html).toContain('boîte refusée (550)');
  });

  /**
   * `post_a_relire` est le seul motif de blocage que l'opérateur peut lever lui-même, et le seul
   * endroit où il le VOIT : le bandeau de l'écran des posts ne compte que les retenues à
   * l'entrée (`compterRetenuesParPost` exclut les contacts déjà inscrits). Lu brut, c'est un
   * identifiant technique qui ne dit ni ce qui se passe, ni où aller.
   */
  it('un envoi bloqué par un post non relu se dit en français, et mène là où la décision se prend', () => {
    const html = renderToStaticMarkup(
      <TableFileDuJour
        envois={[envoi({ id: 'a1', etatDetaille: 'blocked', raisonEchec: 'post_a_relire', contactId: 'contact-1' })]}
        organisationId="org-1"
        campagneId="camp-1"
        libelles={FILE_LIBELLES}
      />,
    );
    expect(html).toContain('Ce message nomme un post que personne n’a relu.');
    expect(html).not.toContain('post_a_relire');
    // Le geste à faire, pas seulement le constat : `not_sendable` met un bouton qui AGIT, le
    // nôtre mène à l'onglet où la relecture se fait.
    expect(html).toContain('Relire le post');
    expect(html).toContain('/campaigns/camp-1/posts');
  });

  /**
   * La BORNE. Les autres motifs techniques s'affichent bruts depuis toujours : c'est une dette
   * antérieure à ce lot, et la traiter au passage ferait passer pour corrigé ce qui ne l'est pas.
   */
  it('les autres motifs techniques restent affichés tels quels : dette antérieure, pas touchée ici', () => {
    const html = renderToStaticMarkup(
      <TableFileDuJour
        envois={[envoi({ id: 'a1', etatDetaille: 'blocked', raisonEchec: 'missing_variable', contactId: 'contact-1' })]}
        organisationId="org-1"
        campagneId="camp-1"
        libelles={FILE_LIBELLES}
      />,
    );
    expect(html).toContain('missing_variable');
    expect(html).not.toContain('Relire le post');
  });
});

describe('TableFileDuJour : nom vers LinkedIn', () => {
  const rendre = (e: LigneTableFileDuJour) =>
    renderToStaticMarkup(<TableFileDuJour envois={[e]} organisationId="org-1" campagneId="camp-1" libelles={FILE_LIBELLES} />);

  it('avec une URL : le nom ouvre le profil dans un nouvel onglet', () => {
    const html = rendre(envoi({ linkedinUrl: 'https://www.linkedin.com/in/exemple-fictif' }));
    expect(html).toContain('href="https://www.linkedin.com/in/exemple-fictif"');
    expect(html).toContain('target="_blank"');
    expect(html).toContain('rel="noopener noreferrer"');
    expect(html).toContain('jr-ico-li');
  });

  it('sans URL : aucun lien LinkedIn, le nom reste', () => {
    const html = rendre(envoi({ linkedinUrl: null }));
    expect(html).not.toContain('linkedin.com');
    expect(html).not.toContain('href="null"');
    expect(html).toContain('Claire Moreau');
  });
});

describe('grouperParHeure', () => {
  it('regroupe des envois consécutifs de la même heure', () => {
    const groupes = grouperParHeure([
      envoi({ id: 'a1', heure: '09:04' }),
      envoi({ id: 'a2', heure: '09:31' }),
      envoi({ id: 'a3', heure: '10:12' }),
    ]);
    expect(groupes).toHaveLength(2);
    expect(groupes[0]).toMatchObject({ heure: '09' });
    expect(groupes[0]!.envois).toHaveLength(2);
    expect(groupes[1]).toMatchObject({ heure: '10' });
    expect(groupes[1]!.envois).toHaveLength(1);
  });

  it('un envoi sans heure connue forme sa propre tranche', () => {
    const groupes = grouperParHeure([envoi({ id: 'a1', heure: null }), envoi({ id: 'a2', heure: '09:04' })]);
    expect(groupes).toHaveLength(2);
    expect(groupes[0]!.heure).toBe('—');
  });

  it('liste vide -> aucune tranche', () => {
    expect(grouperParHeure([])).toEqual([]);
  });
});

describe('intituleTrancheHoraire', () => {
  it('formate une tranche d’une heure', () => {
    expect(intituleTrancheHoraire('09')).toBe('09:00 à 10:00');
  });
  it('boucle correctement à minuit', () => {
    expect(intituleTrancheHoraire('23')).toBe('23:00 à 00:00');
  });
});

describe('TableFileDuJour : relire et retoucher', () => {
  const rendre = (e: LigneTableFileDuJour) =>
    renderToStaticMarkup(<TableFileDuJour envois={[e]} organisationId="org-1" campagneId="camp-1" libelles={FILE_LIBELLES} />);
  const avenir = { envoye: false, livre: false } as const;

  it('un email planifié se relit : le lien ?relire= est présent', () => {
    expect(rendre(envoi({ id: 'a9', canalReel: 'email', etatDetaille: 'scheduled', ...avenir }))).toContain('href="?relire=a9"');
  });

  it('un message LinkedIn accordé se relit aussi', () => {
    expect(rendre(envoi({ id: 'a8', canal: 'linkedin', canalReel: 'linkedin_message', etatDetaille: 'approved', ...avenir }))).toContain('?relire=a8');
  });

  it('une invitation LinkedIn ne se relit pas : aucun texte à relire', () => {
    expect(rendre(envoi({ id: 'a7', canal: 'linkedin', canalReel: 'linkedin_invite', etatDetaille: 'scheduled', ...avenir }))).not.toContain('?relire=');
  });

  // Table de vérité de « Relire » : seule entrée vers l'approbation (TiroirRelecture) pour tout pending_approval,
  // quel que soit le canal ; sinon seulement email / message LinkedIn à venir.
  const CANAUX = [
    ['email', 'email'],
    ['linkedin', 'linkedin_message'],
    ['linkedin', 'linkedin_invite'],
    [undefined, 'letter'],
  ] as const;
  const ETATS = ['scheduled', 'pending_approval', 'approved', 'dispatched', 'blocked', 'failed', 'skipped', 'cancelled'] as const;
  for (const [canal, canalReel] of CANAUX) {
    for (const etat of ETATS) {
      const relisible = canalReel === 'email' || canalReel === 'linkedin_message';
      const attendu = etat === 'pending_approval' || (relisible && (etat === 'scheduled' || etat === 'approved'));
      it(`Relire ${attendu ? 'présent' : 'absent'} : ${canalReel} / ${etat}`, () => {
        const html = rendre(envoi({ id: 'tv', canal, canalReel, etatDetaille: etat, ...avenir }));
        expect(html.includes('?relire=tv')).toBe(attendu);
      });
    }
  }

  it('un texte retouché porte la puce « Texte modifié », un texte du modèle non', () => {
    expect(rendre(envoi({ canalReel: 'email', etatDetaille: 'scheduled', ...avenir, texteModifie: true }))).toContain('Texte modifié');
    expect(rendre(envoi({ canalReel: 'email', etatDetaille: 'scheduled', ...avenir, texteModifie: false }))).not.toContain('Texte modifié');
  });
});
