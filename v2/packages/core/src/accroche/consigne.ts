import { anglesPermis, champsDisponibles } from './entrees.js';
import type { Angle, EntreesAccroche } from './types.js';
import type { tauxMesures } from './apprentissage.js';

type Langue = 'fr' | 'en' | 'nl';

const LANGUES: Record<Langue, string> = {
  fr: 'français',
  en: 'English',
  nl: 'Nederlands (Dutch)',
};

/** Exemples de l'opérateur, fictifs : ils montrent le style, pas la langue de sortie. */
const EXEMPLES_OPERATEUR = [
  'Vous avez réagi au post sur le recrutement des profils techniques : qu\'est-ce qui coince le plus chez vous aujourd\'hui, trouver les candidats ou les convaincre ?',
  'Responsable RH chez Atelier Exemple, ça veut dire quoi concrètement pour vous en ce moment : plutôt recruter ou garder vos équipes ?',
  'Félicitations pour votre nouveau poste de directrice des opérations, qu\'est-ce que vous voulez changer en premier ?',
];

const MAX_EXEMPLES = 5;

const DESCRIPTION_ANGLE: Record<Angle, string> = {
  post_reagi: 'le post auquel la personne a réagi',
  titre: 'son titre ou sa fonction',
  nomination: 'sa nomination récente',
  offre_emploi: 'une offre d\'emploi publiée par son entreprise',
  entreprise: 'son entreprise',
  autre: 'tout autre angle, seulement si aucun des précédents ne convient',
};

export function construireConsigne(p: {
  entrees: EntreesAccroche;
  corpsEtape: string;
  langue: Langue;
  plafond: number;
  exemples: string[];
  regles: string;
  taux: ReturnType<typeof tauxMesures>;
  angleImpose: Angle | null;
}): { system: string; user: string } {
  const permis = anglesPermis(p.entrees);
  const champs = champsDisponibles(p.entrees);
  const exemples = [...EXEMPLES_OPERATEUR, ...p.exemples].slice(0, MAX_EXEMPLES);
  const blocExemples = exemples.map((e) => `<example>${e}</example>`).join('\n');

  let blocAngle: string;
  if (p.angleImpose) {
    blocAngle = `Pour cette accroche, l'angle est imposé : "${p.angleImpose}". Utilise-le.`;
  } else if (p.taux.length > 0) {
    const lignes = p.taux
      .map((t) => `- ${t.angle} : ${Math.round(t.taux * 100)} % de réponses sur ${t.envois} envois`)
      .join('\n');
    blocAngle = `Voici ce qui a le mieux fonctionné jusqu'ici, à titre de préférence. Tu gardes le choix au cas par cas selon les champs fournis :\n${lignes}`;
  } else {
    blocAngle = 'Choisis l\'angle qui s\'appuie sur le fait le plus solide parmi les champs fournis.';
  }

  const system = [
    'Tu écris la phrase d\'accroche d\'un message de prospection : une seule phrase qui ouvre la conversation.',
    '',
    'Le style :',
    '- On parle de la personne d\'abord, de ce qu\'elle fait ou de ce qu\'elle a dit.',
    '- Une question ouverte et concrète, que la personne a envie de répondre.',
    '- Le produit arrive tard, ou pas du tout.',
    '- Registre oral, phrase courte.',
    '- Le tutoiement ou le vouvoiement suit celui du corps de l\'étape.',
    '- Tu ne répètes pas ce que dit déjà le corps de l\'étape.',
    p.regles.trim() === '' ? '' : `\nRègles de l'organisation :\n${p.regles.trim()}`,
    '',
    'Exemples de bonnes accroches :',
    blocExemples,
    '',
    'Les faits :',
    '- Appuie la phrase sur au moins un des champs fournis, et cite chacun de ceux que tu utilises dans "faits".',
    '- Recopie chaque valeur exactement comme elle figure dans le champ, mot pour mot.',
    '- N\'écris aucun nom propre et aucun chiffre qui ne viennent pas des champs fournis.',
    '- Si rien de solide ne s\'appuie sur ces champs, renvoie {"refus": "<motif>"} plutôt qu\'inventer.',
    '',
    blocAngle,
    '',
    `Langue de la phrase : ${LANGUES[p.langue]}.`,
    `Longueur : ${p.plafond} caractères au maximum.`,
    '',
    'Réponds uniquement par un objet JSON, sans texte autour :',
    '{ "angle": "<angle>", "phrase": "<la phrase>", "faits": [{ "champ": "<clé du champ>", "valeur": "<valeur recopiée>" }] }',
    'ou, sans base solide : {"refus": "<motif>"}',
  ]
    .filter((l, i, a) => !(l === '' && a[i - 1] === ''))
    .join('\n');

  const user = [
    'Champs fournis (clé : valeur) :',
    ...Object.entries(champs).map(([cle, valeur]) => `- ${cle} : ${valeur}`),
    '',
    'Angles possibles :',
    ...[...permis, 'autre' as const].map((a) => `- ${a} : ${DESCRIPTION_ANGLE[a]}`),
    '',
    'Corps de l\'étape (l\'accroche le précède) :',
    p.corpsEtape,
  ].join('\n');

  return { system, user };
}
