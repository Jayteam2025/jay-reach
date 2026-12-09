#!/usr/bin/env node
/**
 * Gate anti-hardcodes pour Jay Reach OSS.
 *
 * Scan des strings Jay-spécifiques qui ne doivent pas survivre dans le code.
 * Le projet est une extraction OSS donc les secrets personnels + domains Jay
 * doivent être supprimés.
 *
 * Usage :
 *   node scripts/check-no-jay-hardcodes.mjs            # warn-only (exit 0)
 *   node scripts/check-no-jay-hardcodes.mjs --strict   # exit 1 si violation (CI)
 */
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { join, relative } from 'node:path';

// Les valeurs internes (refs Supabase, UUID) ne sont JAMAIS écrites en clair :
// on compare des SHA-256. Ajouter une valeur : voir l'en-tête de
// scripts/check-donnees-publiques.mjs.
const sha256 = (s) => createHash('sha256').update(s).digest('hex');
const H_UUID_1 = '96139b735b5f03b1f8304c603c375933057dfb0a9abfcc2829a815083c9ca301';
const H_UUID_2 = 'a4485ce0111a34b3ad3442a0205164ceefe48c698a02b40cb0b14558642f174b';
const H_UUID_3 = '02a0d74569a93975f1cf05dbb19eba5b1e4a85be35cdba8590d0d9c762572a14';
const H_REF_PROD = 'f5c4d24ca7279efcc26fedb1eb64ed2c9c4e234f78d114dd8139ff5bad8e493c';
const H_REF_STAGING = 'fda778a040f2b26b3f16d32540729515ebed1201d29c96c3852d22631cd44817';

/** Vrai si la ligne contient (en sous-chaîne) une valeur dont le SHA-256 est 'hash'. */
function containsHashed(line, hash, kind) {
  if (kind === 'uuid') {
    for (const m of line.matchAll(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/g)) {
      if (sha256(m[0]) === hash) return true;
    }
    return false;
  }
  for (const run of line.match(/[a-z]{20,}/g) ?? []) {
    for (let i = 0; i + 20 <= run.length; i++) {
      if (sha256(run.slice(i, i + 20)) === hash) return true;
    }
  }
  return false;
}

const ROOT = join(import.meta.dirname, '..');
const SCAN_DIRS = [
  join(ROOT, 'src'),
  join(ROOT, 'supabase', 'functions'),
  join(ROOT, 'supabase', 'migrations'),
  join(ROOT, 'scripts'),
];
const STRICT = process.argv.includes('--strict');

// Forbidden patterns — real leaks (secrets, personal emails, workspace UUIDs)
// "Jay" branding in product name / text is allowed
const FORBIDDEN = [
  // Jay-specific domain (except mainteiner contact hey@jay-assistant.fr)
  { re: /(?<!hey@)jay-assistant\.fr/, label: 'domaine Jay-assistant.fr hardcodé' },
  // Personal emails (real leaks) — gmail/hotmail/yahoo/outlook hors fichiers de test
  { re: /\w+@(?:gmail|hotmail|yahoo|outlook)\.com/, label: 'email personnel' },
  // Internal workspace UUID (if any)
  { re: /00000000-0000-0000-0000-000000000001/, label: 'hardcoded workspace UUID pattern' },
  // Jay-specific internal UUIDs (must not reappear)
  { re: { test: (l) => containsHashed(l, H_UUID_1, 'uuid') }, label: 'UUID utilisateur Jay interne' },
  { re: { test: (l) => containsHashed(l, H_UUID_2, 'uuid') }, label: 'UUID utilisateur Jay interne' },
  { re: { test: (l) => containsHashed(l, H_UUID_3, 'uuid') }, label: 'UUID utilisateur Jay interne' },
  // Jay company name (must not appear outside placeholder context)
  { re: /HEY JAY/, label: 'nom de société Jay' },
  // Jay Supabase project ref (prod/staging — must not hardcode)
  { re: { test: (l) => containsHashed(l, H_REF_PROD, 'ref') }, label: 'UUID projet Supabase Jay prod' },
  { re: { test: (l) => containsHashed(l, H_REF_STAGING, 'ref') }, label: 'UUID projet Supabase Jay staging' },
  // Jardipro integration (Jay-internal ERP)
  { re: /jardipro/, label: 'intégration ERP Jardipro (Jay-interne)' },
  // CV Jay asset
  { re: /cv-jay-assistant/, label: 'CV Jay Reach (asset Jay-interne)' },
  // Jay-internal CRM detection flag
  { re: /isJayNativeCrm/, label: 'isJayNativeCrm (fonction Jay-interne)' },
];

// Files where certain patterns are legitimate (tests, comments, docs)
const IGNORED_PATH_PARTS = ['__tests__', '.test.', 'node_modules', 'check-no-jay-hardcodes.mjs'];

// Allowlist: specific exceptions for patterns that are legit
const ALLOWLIST = {
  // Personas and Triggers use placeholder UUIDs for multi-workspace filtering
  'ProspectionPersonas.tsx': [
    "INTERNAL_WORKSPACE_ID = '00000000-0000-0000-0000-000000000001'",
  ],
  'ProspectionTriggers.tsx': [
    "INTERNAL_WORKSPACE_ID = '00000000-0000-0000-0000-000000000001'",
  ],
  // Maintainer contact email (authorized in docs / config)
  'SECURITY': [
    'hey@jay-assistant.fr',
  ],
  'README': [
    'hey@jay-assistant.fr',
  ],
  // Generated types from Supabase (project ref in comments/exports)
  'src/integrations/supabase/types.ts': [
    { sha256Ref: H_REF_PROD },
  ],
  // Product name "Jay Reach" is authorized everywhere (not a hardcode leak)
  '*': [
    'Jay Reach',
  ],
};

function* walk(dir) {
  for (const entry of readdirSync(dir)) {
    const full = join(dir, entry);
    try {
      if (statSync(full).isDirectory()) {
        yield* walk(full);
      } else if (
        full.endsWith('.ts') || full.endsWith('.tsx') ||
        full.endsWith('.mjs') || full.endsWith('.sql')
      ) {
        yield full;
      }
    } catch {
      // Ignore permission errors
    }
  }
}

function isAllowlisted(rel, lineNum, lineText) {
  for (const [key, patterns] of Object.entries(ALLOWLIST)) {
    if (key.includes(':')) {
      const [file, lineStr] = key.split(':');
      if (rel.includes(file) && parseInt(lineStr) === lineNum) return true;
    }
    if (rel.includes(key)) {
      const patternList = Array.isArray(patterns) ? patterns : [patterns];
      if (patternList.some(p => (typeof p === 'string' && lineText.includes(p)) ||
        (p && typeof p === 'object' && containsHashed(lineText, p.sha256Ref, 'ref')))) return true;
    }
  }
  return false;
}

const violations = [];

for (const scanDir of SCAN_DIRS) {
  for (const file of walk(scanDir)) {
    const rel = relative(ROOT, file);

    // Skip ignored paths
    if (IGNORED_PATH_PARTS.some(p => rel.includes(p))) continue;

    try {
      const lines = readFileSync(file, 'utf8').split('\n');
      lines.forEach((line, i) => {
        // Skip comments
        if (line.trimStart().startsWith('//') || line.trimStart().startsWith('*')) return;

        for (const { re, label, except } of FORBIDDEN) {
          // Skip if file is in except list
          if (except && except.some(ex => rel.includes(ex))) continue;

          if (re.test(line)) {
            if (!isAllowlisted(rel, i + 1, line)) {
              violations.push({
                rel,
                line: i + 1,
                label,
                text: line.trim().slice(0, 100),
              });
            }
          }
        }
      });
    } catch {
      // Ignore read errors (binary files, etc)
    }
  }
}

if (violations.length === 0) {
  console.log('[OK] check-no-jay-hardcodes: aucun secret ou domaine Jay détecté.');
  process.exit(0);
}

console.log(`[ERROR] check-no-jay-hardcodes: ${violations.length} occurrence(s) détectée(s)${STRICT ? '' : ' (warn-only)'}\n`);
for (const v of violations) {
  console.log(`  ${v.rel}:${v.line}  [${v.label}]`);
  console.log(`    ${v.text}`);
}
console.log('');

process.exit(STRICT ? 1 : 0);
