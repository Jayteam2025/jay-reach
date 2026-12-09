#!/usr/bin/env node
/**
 * Garde-fou « données réelles dans un dépôt public ».
 *
 * Le dépôt est public : aucune ref Supabase, aucun identifiant interne, aucun nom
 * de personne réelle, aucune IP ni adresse e-mail réelle ne doit y figurer. Ce
 * script lit les fichiers suivis (`git ls-files`, hors binaires et lockfiles) et
 * sort en code 1 avec la liste `chemin:ligne: règle` s'il trouve une violation.
 * Il n'affiche jamais la valeur en entier (3 premiers caractères + « … »).
 *
 * Règles
 *   a. valeurs interdites CONNUES, stockées uniquement sous forme de SHA-256
 *      (refs Supabase, UUID internes, noms de personnes) : chaque jeton candidat
 *      de chaque ligne est haché puis comparé.
 *   b. ref Supabase en contexte (`<ref>.supabase.co`, `postgres.<ref>`,
 *      `--project-ref <ref>`, `project_id = "<ref>"`...) avec une ref de 20 lettres
 *      minuscules, même inconnue. Placeholders tolérés : une seule lettre répétée
 *      ou un motif de la liste PLACEHOLDER_REFS.
 *   c. IPv4 dans les fichiers de test et les *.md, hors plages de documentation
 *      (RFC 5737), locales et privées (voir IPV4_OK).
 *   d. e-mails dans les fichiers de test : domaine réservé (example.*, .test,
 *      .invalid...), webmail grand public ou domaine factice de la liste
 *      DOMAINES_FACTICES.
 *   e. échappatoire : une ligne contenant `donnees-publiques: autorise` est
 *      ignorée. À utiliser avec parcimonie, et jamais pour une vraie donnée.
 *
 * Ajouter une valeur interdite (sans l'écrire dans le dépôt) :
 *   node -e "console.log(require('crypto').createHash('sha256').update(process.argv[1]).digest('hex'))" "valeur"
 * puis coller le hex dans HASHES (en minuscules, sans accents pour un nom).
 *
 * Lancer : node scripts/check-donnees-publiques.mjs   (ou pnpm check:donnees)
 */
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const ESCAPE = 'donnees-publiques: autorise';

// ---------------------------------------------------------------- règle a
// SHA-256 -> famille. 'auteur' = nom légitime dans les fichiers de AUTEUR_PATHS.
const HASHES = new Map([
  // refs de projets Supabase
  ['14a7142de1f1a9bb1c0853b181fc02a44c1c74452d84a867df14649bf560165c', 'ref'],
  ['ef8192f5fd312eb18b8a969e42e584b1bc9494d75607610096eba8c8910b59ab', 'ref'],
  ['f5c4d24ca7279efcc26fedb1eb64ed2c9c4e234f78d114dd8139ff5bad8e493c', 'ref'],
  ['fda778a040f2b26b3f16d32540729515ebed1201d29c96c3852d22631cd44817', 'ref'],
  // UUID internes
  ['52841d75eeb8790829a9738a366c863b7236d808ea59a1a5090860a248a7eda5', 'uuid'],
  ['02a0d74569a93975f1cf05dbb19eba5b1e4a85be35cdba8590d0d9c762572a14', 'uuid'],
  ['96139b735b5f03b1f8304c603c375933057dfb0a9abfcc2829a815083c9ca301', 'uuid'],
  ['a4485ce0111a34b3ad3442a0205164ceefe48c698a02b40cb0b14558642f174b', 'uuid'],
  // noms de personnes réelles ou d'entreprises clientes
  ['6b6f37453ec1d80d436ad1459a6d687a350d00029c23e16b6e260391cafb3ea3', 'auteur'],
  ['e6c4be4625792d951923acef9e37bb3234c8b082501b38f4400d10d389c35319', 'auteur'],
  ['b17853408ef37de25a8f1b137dcab525287cbb0dc83da3fa73f3be94765d167d', 'nom'],
  ['50d3735b39ef5074d089e7e254fd955522eea8e971472912ce1f33ca38559ed7', 'auteur'],
  ['13bb553c06da0683e733c46a9840bfbe2e2fa76f00f0220307f5b4fb2e636aaa', 'nom'],
  ['7679289f40e76facb5e96dab824ffe7eb8f4b4f3afd853ed6dd5825d0958e4e2', 'nom'],
  ['7bed32995b6b1938114aba42bbbf8cd7679782f59abb43507ed8d11e9a724556', 'nom'],
  ['89c8a88face3bead9b356eddb90bde6c02cd0a19361bd554a842177409db2f29', 'nom'],
  ['119802b51df9434ce77354870d2b359afd4ecd72a19a7ce1dd5fd5d460cb72e8', 'nom'],
  ['deca3d8ad6e4b10dbe2d180957baf79a7372123ef4a0ca3a15f5f7babe52a9e7', 'nom'],
  // identifiant de profil LinkedIn réel (nom et prénom attachés)
  ['5b096e6134cae73c4aa9370396c8064a62e70260d7c3878761e3c929141bd6e0', 'nom'],
]);

// Chemins où le nom d'auteur / éditeur est légitime (licence, CLA, ADR, journal).
const AUTEUR_PATHS =
  /(^|\/)(LICENSE[^/]*|CLA[^/]*|CODEOWNERS|signatures\/.*|docs\/adr\/.*|v2\/CHANGELOG\.md)$/;

// ---------------------------------------------------------------- règle b
const PLACEHOLDER_REFS = new Set([]);
const REF_CONTEXTS = [
  /(?<![a-z0-9])([a-z]{20})\.supabase\.(?:co|com|net|in)\b/g,
  /(?<![a-z0-9])postgres\.([a-z]{20})(?![a-z])/g,
  /--project-ref[ =]+["']?([a-z]{20})(?![a-z])/g,
  /project[_-]?(?:id|ref)\w*["']?\s*[:=]\s*["']?([a-z]{20})(?![a-z])/gi,
];

// ---------------------------------------------------------------- règle c
const IPV4_OK = [
  [192, 0, 2], [198, 51, 100], [203, 0, 113], // RFC 5737 (/24)
  [192, 168], [169, 254], // /16
];
function ipv4Autorisee([a, b, c, d]) {
  if (a === 127 || a === 10) return true;
  if (a === 172 && b >= 16 && b <= 31) return true;
  if (a === 0 && b === 0 && c === 0 && d === 0) return true;
  if (a === 255 && b === 255 && c === 255 && d === 255) return true;
  return IPV4_OK.some((p) => p.every((v, i) => [a, b, c][i] === v));
}

// ---------------------------------------------------------------- règle d
const TLD_RESERVES = new Set(['test', 'example', 'exemple', 'invalid', 'localhost', 'local']);
const DOMAINES_RESERVES = ['example.com', 'example.org', 'example.net'];
const estReserve = (dom) =>
  TLD_RESERVES.has(dom.slice(dom.lastIndexOf('.') + 1)) ||
  DOMAINES_RESERVES.some((d) => dom === d || dom.endsWith('.' + d));
const WEBMAILS = new Set([
  'gmail.com', 'googlemail.com', 'outlook.com', 'hotmail.com', 'hotmail.fr',
  'yahoo.com', 'yahoo.fr', 'live.fr', 'icloud.com',
]);
// Domaines de remplissage manifestement factices (aucune personne ou entreprise réelle).
// (le domaine ou l'un de ses sous-domaines est accepté)
const DOMAINES_FACTICES = [
  'exemple.fr', 'exemple.com', 'exemple.co', 'acme.fr', 'acme.com', 'domaine.com',
  'x.com', 'x.fr', 'y.com', 'b.fr', 'b.com', 'd.com', 'd.fr',
  'test.fr', 'alpha.fr',
  'hxcore.ol', // fausse fin d'identifiant de message (test de en-têtes References)
];
const TLD_FICHIER = new Set(['png', 'jpg', 'jpeg', 'gif', 'svg', 'webp', 'ts', 'tsx', 'js', 'mjs', 'cjs', 'json', 'css', 'md', 'html', 'yml', 'yaml']);

// ---------------------------------------------------------------- fichiers
const TEST_PATH = /(\.test\.|\.spec\.|\/test\/|\/tests\/|__tests__|\/e2e\/|fixtures)/;
const LOCKFILES = new Set(['pnpm-lock.yaml', 'deno.lock']);
const BINARY_EXT = /\.(png|jpe?g|gif|webp|avif|bmp|ico|pdf|woff2?|ttf|otf|eot|zip|gz|tgz|tar|mp[34]|mov|webm|wasm)$/i;

const memo = new Map();
const sha = (s) => {
  let h = memo.get(s);
  if (h === undefined) {
    h = createHash('sha256').update(s).digest('hex');
    memo.set(s, h);
  }
  return h;
};
const mask = (v) => `${v.slice(0, 3)}…`;
const sansAccents = (s) => s.normalize('NFD').replace(/[̀-ͯ]/g, '');

export const estTest = (path) => TEST_PATH.test(`/${path}`);

/** Analyse le texte d'un fichier. Retourne [{ line, rule, value }]. */
export function scanText(path, text) {
  const out = [];
  const test = estTest(path);
  const md = /\.md$/i.test(path);
  const auteur = AUTEUR_PATHS.test(path);
  const lines = text.split(/\r?\n/);
  lines.forEach((line, idx) => {
    if (line.includes(ESCAPE)) return;
    const n = idx + 1;
    const add = (rule, value) => out.push({ line: n, rule, value });

    // a. jetons hachés
    for (const m of line.matchAll(/\b[a-z]{20}\b/g)) {
      if (HASHES.get(sha(m[0])) === 'ref') add('a:ref Supabase connue', m[0]);
    }
    for (const m of line.matchAll(/[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}/g)) {
      if (HASHES.get(sha(m[0].toLowerCase())) === 'uuid') add('a:UUID interne connu', m[0]);
    }
    if (/[a-zA-Z]{4}/.test(line)) {
      const mots = new Set();
      for (const run of sansAccents(line).match(/[A-Za-z]{4,}/g) ?? []) {
        mots.add(run.toLowerCase());
        for (const w of run.match(/[A-Z]?[a-z]+|[A-Z]+(?![a-z])/g) ?? []) {
          if (w.length >= 4) mots.add(w.toLowerCase());
        }
      }
      for (const w of mots) {
        const fam = HASHES.get(sha(w));
        if ((fam === 'nom' || (fam === 'auteur' && !auteur))) add('a:nom réel connu', w);
      }
    }

    // b. ref Supabase en contexte
    for (const re of REF_CONTEXTS) {
      re.lastIndex = 0;
      for (const m of line.matchAll(re)) {
        const ref = m[1].toLowerCase();
        if (new Set(ref).size === 1 || PLACEHOLDER_REFS.has(ref)) continue;
        add('b:ref Supabase en contexte', ref);
      }
    }

    // c. IPv4 (tests et markdown)
    if (test || md) {
      for (const m of line.matchAll(/(?<![\w.])(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})(?!\w|\.\d)/g)) {
        const o = m.slice(1, 5).map(Number);
        if (o.some((x) => x > 255)) continue;
        if (!ipv4Autorisee(o)) add('c:IPv4 réelle possible', m[0]);
      }
    }

    // d. e-mails (tests)
    if (test) {
      for (const m of line.matchAll(/[A-Za-z0-9._%+-]+@([A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)+)/g)) {
        const dom = m[1].toLowerCase();
        const tld = dom.slice(dom.lastIndexOf('.') + 1);
        if (!/^[a-z]{2,}$/.test(tld) || TLD_FICHIER.has(tld)) continue;
        if (estReserve(dom) || WEBMAILS.has(dom) || DOMAINES_FACTICES.some((d) => dom === d || dom.endsWith('.' + d))) continue;
        add('d:e-mail à domaine non réservé', m[0]);
      }
    }
  });
  return out;
}

/** Fichiers suivis, hors lockfiles et binaires. */
export function fichiersSuivis() {
  const sortie = execFileSync('git', ['ls-files', '-z'], {
    cwd: ROOT,
    encoding: 'utf8',
    maxBuffer: 64 * 1024 * 1024,
  });
  return sortie
    .split('\0')
    .filter(Boolean)
    .filter((p) => !LOCKFILES.has(p.slice(p.lastIndexOf('/') + 1)) && !BINARY_EXT.test(p));
}

function main() {
  const violations = [];
  for (const path of fichiersSuivis()) {
    const abs = join(ROOT, path);
    if (!existsSync(abs)) continue;
    let buf;
    try {
      buf = readFileSync(abs);
    } catch {
      continue;
    }
    if (buf.subarray(0, 8000).includes(0)) continue; // binaire
    for (const v of scanText(path, buf.toString('utf8'))) violations.push({ path, ...v });
  }
  if (violations.length === 0) {
    console.log('[OK] check-donnees-publiques: aucune donnée réelle détectée.');
    return 0;
  }
  console.log(`[ERREUR] check-donnees-publiques: ${violations.length} violation(s)\n`);
  for (const v of violations) console.log(`${v.path}:${v.line}: ${v.rule} (${mask(v.value)})`);
  console.log(`\nFaux positif sur une ligne : y ajouter « ${ESCAPE} » (avec parcimonie).`);
  return 1;
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  process.exitCode = main();
}
