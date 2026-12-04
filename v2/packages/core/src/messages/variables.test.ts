import { describe, expect, it } from 'vitest';
import {
  countWords,
  exceedsWordLimit,
  extractVariableNames,
  normalizeListColumnName,
  parseTemplateTokens,
  renderTemplate,
  renderTemplatePartial,
  validateTemplateVariables,
  normalizeVariableSyntax,
  utiliseAccroche,
  variablesProposees,
  VARIABLES_HERITEES,
} from './variables.js';

describe('extraction des variables', () => {
  it('extrait les noms distincts dans l’ordre', () => {
    expect(extractVariableNames('Bonjour {{prenom}} de {{entreprise}}, re-{{prenom}}')).toEqual([
      'prenom',
      'entreprise',
    ]);
  });

  it('parse la syntaxe de repli {{x|défaut}}', () => {
    const [t] = parseTemplateTokens('{{signal_zone|votre secteur}}');
    expect(t).toMatchObject({ name: 'signal_zone', fallback: 'votre secteur' });
  });

  it('distingue absence de repli et repli vide', () => {
    expect(parseTemplateTokens('{{ville}}')[0]?.fallback).toBeNull();
    expect(parseTemplateTokens('{{ville|}}')[0]?.fallback).toBe('');
  });

  it('tolère les espaces internes et la casse', () => {
    expect(parseTemplateTokens('{{  Prenom  }}')[0]).toMatchObject({ name: 'prenom' });
  });
});

describe('validation statique à l’enregistrement', () => {
  it('accepte les variables disponibles pour la nature', () => {
    expect(validateTemplateVariables('{{prenom}} chez {{entreprise}} — {{signal_titre}}', 'signal')).toEqual([]);
    expect(validateTemplateVariables('{{prenom}} — {{contexte}}', 'list')).toEqual([]);
  });

  it('refuse une variable signal dans une campagne liste (message explicite)', () => {
    const issues = validateTemplateVariables('{{signal_date}}', 'list');
    expect(issues).toHaveLength(1);
    expect(issues[0]).toMatchObject({ variable: 'signal_date', kind: 'unavailable' });
    expect(issues[0]?.message).toContain("n'existe pas pour une campagne alimentée par une liste");
  });

  it('refuse {{contexte}} dans une campagne signal', () => {
    expect(validateTemplateVariables('{{contexte}}', 'signal')[0]).toMatchObject({ kind: 'unavailable' });
  });

  it('refuse une variable inconnue', () => {
    expect(validateTemplateVariables('{{couleur_pref}}', 'signal')[0]).toMatchObject({
      variable: 'couleur_pref',
      kind: 'unknown',
    });
  });

  it('interdit une valeur de repli sur {{prenom}}', () => {
    expect(validateTemplateVariables('{{prenom|cher client}}', 'signal')[0]).toMatchObject({
      kind: 'fallback_forbidden',
    });
  });

  it('ne signale chaque problème qu’une fois', () => {
    expect(validateTemplateVariables('{{x}} {{x}}', 'signal')).toHaveLength(1);
  });
});

describe('rendu et variables manquantes (blocage)', () => {
  it('substitue les valeurs présentes', () => {
    const r = renderTemplate('Bonjour {{prenom}} de {{entreprise}}', { prenom: 'Alice', entreprise: 'Acme' });
    expect(r.text).toBe('Bonjour Alice de Acme');
    expect(r.missing).toEqual([]);
  });

  it('utilise la valeur de repli quand la variable est vide', () => {
    const r = renderTemplate('dans {{signal_zone|votre secteur}}', { signal_zone: '' });
    expect(r.text).toBe('dans votre secteur');
    expect(r.missing).toEqual([]);
  });

  it('remonte une variable vide sans repli (jamais de {{champ}} littéral)', () => {
    const r = renderTemplate('Bonjour {{prenom}}', { prenom: '   ' });
    expect(r.missing).toEqual(['prenom']);
    expect(r.text).not.toContain('{{');
    expect(r.text).toBe('Bonjour ');
  });

  it('remonte plusieurs manquantes, distinctes', () => {
    const r = renderTemplate('{{prenom}} {{entreprise}} {{prenom}}', {});
    expect(r.missing).toEqual(['prenom', 'entreprise']);
  });
});

describe('renderTemplatePartial (aperçu sans requête supplémentaire, file du jour)', () => {
  it('substitue une variable dont la valeur est disponible', () => {
    const r = renderTemplatePartial('Bonjour {{prenom}}', { prenom: 'Alice' });
    expect(r).toBe('Bonjour Alice');
  });

  it('laisse le gabarit brut pour une variable non cherchée à cet appel (jamais blanchie)', () => {
    const r = renderTemplatePartial('votre recrutement de {{liste_intitule_poste}}', { prenom: 'Alice' });
    expect(r).toBe('votre recrutement de {{liste_intitule_poste}}');
  });

  it('mélange substitution et gabarit brut dans le même texte', () => {
    const r = renderTemplatePartial('{{prenom}}, poste : {{liste_intitule_poste}}', { prenom: 'Alice', nom: undefined });
    expect(r).toBe('Alice, poste : {{liste_intitule_poste}}');
  });

  it('applique le repli quand la valeur cherchée est vide', () => {
    const r = renderTemplatePartial('Bonjour {{prenom|là}}', { prenom: undefined });
    expect(r).toBe('Bonjour là');
  });

  it('sans repli, une valeur cherchée mais vide garde le gabarit brut (aperçu, pas un envoi)', () => {
    const r = renderTemplatePartial('Bonjour {{prenom}}', { prenom: undefined });
    expect(r).toBe('Bonjour {{prenom}}');
  });
});

describe('contraintes de longueur par canal', () => {
  it('compte les mots', () => {
    expect(countWords('  un  deux trois ')).toBe(3);
    expect(countWords('')).toBe(0);
  });

  it('applique le plafond de la note LinkedIn (45 mots)', () => {
    const court = Array(45).fill('mot').join(' ');
    const long = Array(46).fill('mot').join(' ');
    expect(exceedsWordLimit(court, 'linkedin_invite')).toBe(false);
    expect(exceedsWordLimit(long, 'linkedin_invite')).toBe(true);
  });

  it('distingue email d’ouverture (90) et relance (70)', () => {
    const texte = Array(80).fill('mot').join(' ');
    expect(exceedsWordLimit(texte, 'email_opening')).toBe(false);
    expect(exceedsWordLimit(texte, 'email_followup')).toBe(true);
  });
});

describe('on écrit le nom, le reste se répare', () => {
  it('accepte une accolade simple, la casse et les espaces', () => {
    // La double accolade est une convention de développeur. Un opérateur qui
    // écrit ce qu'il a sous les yeux ne doit pas voir son message partir avec
    // les accolades visibles chez le prospect.
    expect(normalizeVariableSyntax('Bonjour {prenom},')).toBe('Bonjour {{prenom}},');
    expect(normalizeVariableSyntax('Bonjour {Prenom},')).toBe('Bonjour {{prenom}},');
    expect(normalizeVariableSyntax('Bonjour { prenom },')).toBe('Bonjour {{prenom}},');
    expect(normalizeVariableSyntax('Bonjour {{ PRENOM }},')).toBe('Bonjour {{prenom}},');
  });

  it('garde les valeurs de repli', () => {
    expect(normalizeVariableSyntax('à {ville|votre région}')).toBe('à {{ville|votre région}}');
  });

  it('ne touche pas à ce qui n’est pas une variable connue', () => {
    // Sans cette réserve, « {50} euros » deviendrait une variable fantôme, et
    // le message serait bloqué à l'envoi pour une accolade décorative.
    expect(normalizeVariableSyntax('le tarif est de {50} euros')).toBe('le tarif est de {50} euros');
    expect(normalizeVariableSyntax('accolade {décorative ici}')).toBe('accolade {décorative ici}');
  });

  it('signale un nom qui ressemble à une variable ratée', () => {
    // `{name}` traversait tous les contrôles et partait littéralement.
    const soucis = validateTemplateVariables('Bonjour {name},', 'signal');
    expect(soucis).toHaveLength(1);
    expect(soucis[0]?.variable).toBe('name');
    expect(soucis[0]?.kind).toBe('unknown');
  });

  it('laisse passer une accolade qui ne prétend pas être une variable', () => {
    expect(validateTemplateVariables('le tarif est de {50} euros', 'signal')).toEqual([]);
    expect(validateTemplateVariables('accolade {avec des mots} ici', 'signal')).toEqual([]);
  });

  it('propose la variable la plus proche quand le nom est presque bon', () => {
    const soucis = validateTemplateVariables('Bonjour {{prenoms}},', 'signal');
    expect(soucis[0]?.suggestion).toBe('prenom');
  });
});

describe('le vocabulaire du socle v1 est traduit', () => {
  it('convertit les noms hérités vers leurs équivalents', () => {
    // Les modèles importés parlent encore anglais : la migration des données
    // legacy a recopié les corps tels quels. Ce n'est pas une invention de
    // l'opérateur, ces noms étaient ceux de Jay Reach avant la refonte.
    expect(normalizeVariableSyntax('Bonjour {first_name} chez {company}')).toBe(
      'Bonjour {{prenom}} chez {{entreprise}}',
    );
    expect(normalizeVariableSyntax('{{company_name}} recrute un {{job_title}}')).toBe(
      '{{entreprise}} recrute un {{poste}}',
    );
  });

  it('accepte salutation, qui existait en v1 et manquait ici', () => {
    // `prenom` interdit toute valeur de repli, pour ne jamais expédier
    // « Bonjour , ». `salutation` porte le cas du prénom inconnu.
    expect(validateTemplateVariables('{salutation}\n\nVotre annonce…', 'signal')).toEqual([]);
    expect(normalizeVariableSyntax('{salutation}')).toBe('{{salutation}}');
  });

  it('laisse signature en erreur tant qu’aucun extrait ne porte ce nom', () => {
    // Sa valeur ne dépend pas du prospect : c'est un extrait de l'organisation,
    // pas une variable. Sans extrait défini, le nom reste inconnu.
    const soucis = validateTemplateVariables('Cordialement,\n{{signature}}', 'signal');
    expect(soucis).toHaveLength(1);
    expect(soucis[0]?.variable).toBe('signature');
  });

  it('accepte un extrait déclaré par l’organisation', () => {
    expect(validateTemplateVariables('Cordialement,\n{{signature}}', 'signal', ['signature'])).toEqual([]);
  });
});

describe('normalisation d’un nom de colonne CSV', () => {
  it('met en minuscules et retire les accents', () => {
    expect(normalizeListColumnName('Intitulé Poste')).toBe('intitule_poste');
  });

  it('remplace tout caractère hors [a-z0-9] par un underscore', () => {
    expect(normalizeListColumnName('Date d\'entrée')).toBe('date_d_entree');
    expect(normalizeListColumnName('CA (k€)')).toBe('ca_k');
  });

  it('réduit les underscores en double et retire ceux de tête/queue', () => {
    expect(normalizeListColumnName('  --Ville--  ')).toBe('ville');
    expect(normalizeListColumnName('a   b')).toBe('a_b');
  });

  it('une colonne qui ne normalise vers rien donne une chaîne vide', () => {
    expect(normalizeListColumnName('   ')).toBe('');
    expect(normalizeListColumnName('---')).toBe('');
  });
});

describe('variables de colonnes importées {{liste_*}}', () => {
  it('accepte {{liste_intitule_poste}}, connue seulement à l’import', () => {
    expect(validateTemplateVariables('{{liste_intitule_poste}}', 'list')).toEqual([]);
    // Le pattern liste_ est accepté quelle que soit la nature : les colonnes ne
    // dépendent pas de signal/liste, elles dépendent du fichier importé.
    expect(validateTemplateVariables('{{liste_intitule_poste}}', 'signal')).toEqual([]);
  });

  it('autorise le repli sur une variable liste_', () => {
    const r = renderTemplate('{{liste_intitule_poste|non renseigné}}', {});
    expect(r.text).toBe('non renseigné');
    expect(r.missing).toEqual([]);
  });

  it('rejette un nom liste_ mal formé (accent) et propose la forme normalisée', () => {
    const soucis = validateTemplateVariables('{{liste_Intitulé}}', 'list');
    expect(soucis).toHaveLength(1);
    expect(soucis[0]?.kind).toBe('unknown');
    expect(soucis[0]?.suggestion).toBe('liste_intitule');
  });

  it('rejette un nom liste_ mal formé (tiret) et propose la forme normalisée', () => {
    const soucis = validateTemplateVariables('{{liste-intitule-poste}}', 'list');
    expect(soucis).toHaveLength(1);
    expect(soucis[0]?.kind).toBe('unknown');
    expect(soucis[0]?.suggestion).toBe('liste_intitule_poste');
  });

  it('une variable manquante sans repli remonte dans missing', () => {
    const r = renderTemplate('{{liste_intitule_poste}}', {});
    expect(r.missing).toEqual(['liste_intitule_poste']);
    expect(r.text).toBe('');
  });

  it('tolère l’accolade simple sur un nom liste_ bien formé, comme pour les variables standard', () => {
    // Contresens trouvé en relecture : {liste_poste} tombait dans le message
    // générique « retirez les accolades », alors qu'il en faut une de plus.
    expect(normalizeVariableSyntax('Bonjour {liste_poste}')).toBe('Bonjour {{liste_poste}}');
    expect(validateTemplateVariables('{liste_poste}', 'list')).toEqual([]);
  });

  it('un nom liste_ mal formé en accolade simple reste rejeté avec suggestion', () => {
    const soucis = validateTemplateVariables('{liste-poste}', 'list');
    expect(soucis).toHaveLength(1);
    expect(soucis[0]?.kind).toBe('unknown');
    expect(soucis[0]?.suggestion).toBe('liste_poste');
  });

  it('{{liste_}} (préfixe seul, sans colonne) ne produit qu’un seul problème', () => {
    expect(validateTemplateVariables('{{liste_}}', 'list')).toHaveLength(1);
  });

  it('signale l’espace, pas seulement l’accent et le tiret, dans le message d’un nom mal formé', () => {
    const soucis = validateTemplateVariables('{{liste poste}}', 'list');
    expect(soucis).toHaveLength(1);
    expect(soucis[0]?.message).toContain('espace');
    expect(soucis[0]?.suggestion).toBe('liste_poste');
  });
});

describe('variables d’accroche de post', () => {
  const POST = ['post_auteur', 'post_sujet', 'post_url', 'post_date'] as const;

  it('sont acceptées dans une campagne de signal', () => {
    expect(validateTemplateVariables(POST.map((v) => `{{${v}}}`).join(' '), 'signal')).toEqual([]);
  });

  it('sont refusées dans une campagne de liste', () => {
    const issues = validateTemplateVariables('{{post_auteur}}', 'list');
    expect(issues[0]).toMatchObject({ variable: 'post_auteur', kind: 'unavailable' });
  });

  it('refusent un repli sur l’auteur et sur le sujet, comme sur le prénom', () => {
    for (const v of ['post_auteur', 'post_sujet']) {
      expect(validateTemplateVariables(`{{${v}|votre secteur}}`, 'signal')[0]).toMatchObject({
        variable: v,
        kind: 'fallback_forbidden',
      });
    }
  });

  it('gardent le repli sur l’adresse et sur la date, qui ne portent pas l’accroche', () => {
    expect(validateTemplateVariables('{{post_url|un lien}} {{post_date|récemment}}', 'signal')).toEqual([]);
  });

  it('un rendu sans valeur met l’auteur et le sujet dans `missing`', () => {
    const r = renderTemplate('{{post_auteur}} : {{post_sujet}}', { post_auteur: undefined, post_sujet: null });
    expect(r.missing.sort()).toEqual(['post_auteur', 'post_sujet']);
  });

  it('un rendu avec valeurs les substitue', () => {
    const r = renderTemplate('{{post_auteur}} sur {{post_sujet}}', { post_auteur: 'Ana Test', post_sujet: 'le recrutement' });
    expect(r).toEqual({ text: 'Ana Test sur le recrutement', missing: [] });
  });
});

describe('variablesProposees (source unique des puces)', () => {
  it('signal sans source de post : ni variable de liste ni variable de post', () => {
    const v = variablesProposees('signal', false);
    expect(v).toContain('signal_titre');
    expect(v).toContain('prenom');
    expect(v).not.toContain('contexte');
    expect(v.some((n) => n.startsWith('post_'))).toBe(false);
  });

  it('propose accroche_ia, sauf pour un courrier', () => {
    expect(variablesProposees('signal', false)).toContain('accroche_ia');
    expect(variablesProposees('signal', false, 'email')).toContain('accroche_ia');
    expect(variablesProposees('signal', false, 'letter')).not.toContain('accroche_ia');
    expect(variablesProposees('list', true, 'letter')).toContain('prenom');
  });

  it('signal avec source de post : propose les quatre variables de post', () => {
    const v = variablesProposees('signal', true);
    expect(v).toEqual(expect.arrayContaining(['post_auteur', 'post_sujet', 'post_url', 'post_date']));
  });

  it('liste : aucune variable de signal, jamais de variable de post, même avec le drapeau', () => {
    const v = variablesProposees('list', true);
    expect(v).toContain('contexte');
    expect(v).toContain('prenom');
    expect(v.some((n) => n.startsWith('signal_') || n === 'lien_offre' || n.startsWith('post_'))).toBe(false);
  });

  it('ne propose aucun alias hérité, et chaque nom proposé est valide pour la nature', () => {
    for (const nature of ['signal', 'list'] as const) {
      const v = variablesProposees(nature, true);
      for (const alias of Object.keys(VARIABLES_HERITEES)) expect(v).not.toContain(alias);
      expect(validateTemplateVariables(v.map((n) => `{{${n}}}`).join(' '), nature)).toEqual([]);
    }
  });
});

describe('variable {{accroche_ia}}', () => {
  it('est acceptée dans les deux natures et proposée', () => {
    expect(validateTemplateVariables('{{accroche_ia}}', 'signal')).toEqual([]);
    expect(validateTemplateVariables('{{accroche_ia}}', 'list')).toEqual([]);
    expect(variablesProposees('list', false)).toContain('accroche_ia');
  });

  it('accroche_ia sans repli est refusée', () => {
    expect(validateTemplateVariables('{{accroche_ia|Bonjour}}', 'signal')[0]).toMatchObject({
      variable: 'accroche_ia',
      kind: 'fallback_forbidden',
    });
  });

  it('une accroche absente la met dans `missing`', () => {
    expect(renderTemplate('{{accroche_ia}}', {}).missing).toEqual(['accroche_ia']);
  });

  it('utiliseAccroche reconnaît la variable, espaces et casse tolérés', () => {
    expect(utiliseAccroche('Bonjour {{accroche_ia}}')).toBe(true);
    expect(utiliseAccroche('Bonjour {{ Accroche_IA }}')).toBe(true);
    expect(utiliseAccroche('Bonjour {{accroche_ia|x}}')).toBe(true);
    expect(utiliseAccroche('Bonjour {{prenom}} accroche_ia')).toBe(false);
    expect(utiliseAccroche('')).toBe(false);
  });
});
