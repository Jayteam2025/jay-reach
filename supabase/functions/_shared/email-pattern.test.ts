import { assertEquals } from "https://deno.land/std@0.224.0/assert/mod.ts";
import {
  buildEmail,
  detectPattern,
  normalizeNamePart,
  type EmailSample,
} from "./email-pattern.ts";

// ─── normalizeNamePart ──────────────────────────────────────────────────────

Deno.test("normalizeNamePart: accents", () => {
  assertEquals(normalizeNamePart("Anaïs"), "anais");
  assertEquals(normalizeNamePart("Émilie"), "emilie");
  assertEquals(normalizeNamePart("François"), "francois");
});

Deno.test("normalizeNamePart: trim + lowercase", () => {
  assertEquals(normalizeNamePart("  Marie  "), "marie");
  assertEquals(normalizeNamePart("MARIE"), "marie");
});

Deno.test("normalizeNamePart: stripSpaces preserve les tirets", () => {
  // "Jean-Pierre" : on garde le tiret (variante de prenom)
  assertEquals(normalizeNamePart("Jean-Pierre"), "jean-pierre");
  // "Le Bras" : strip les espaces avec stripSpaces:true (nom compose)
  assertEquals(normalizeNamePart("Le Bras", { stripSpaces: true }), "lebras");
  assertEquals(normalizeNamePart("De Sousa", { stripSpaces: true }), "desousa");
});

Deno.test("buildEmail: first compose strip espaces (bug Energie 2026-05-18)", () => {
  // "EL HARRAK" en first_name produisait "el harrak.bellamy@energie-groupe.test" (espace)
  const email = buildEmail("first.last", "EL HARRAK", "Bellamy", "energie-groupe.test");
  assertEquals(email, "elharrak.bellamy@energie-groupe.test");
  if (email && email.split("@")[0].includes(" ")) {
    throw new Error(`Espace detecte dans local-part : ${email}`);
  }
});

Deno.test("buildEmail: nom compose dans last_name strip aussi", () => {
  assertEquals(
    buildEmail("first.last", "Marjane", "Ben salah", "energie-groupe.test"),
    "marjane.bensalah@energie-groupe.test",
  );
});

Deno.test("buildEmail: tirets preserves (Jean-Pierre)", () => {
  assertEquals(
    buildEmail("first.last", "Jean-Pierre", "Dupont", "x.com"),
    "jean-pierre.dupont@x.com",
  );
});

Deno.test("normalizeNamePart: vide / null", () => {
  assertEquals(normalizeNamePart(""), "");
  assertEquals(normalizeNamePart(null), "");
  assertEquals(normalizeNamePart(undefined), "");
});

// ─── detectPattern : cas reels valides empiriquement ────────────────────────

const PAPREC_SAMPLES: EmailSample[] = [
  { first_name: "Allan", last_name: "Mortier", email: "allan.mortier@recyclage-pro.test" },
  { first_name: "Amanda", last_name: "VANDEREN", email: "amanda.vanderen@recyclage-pro.test" },
  { first_name: "Anaïs", last_name: "Benali-Kerjean", email: "anais.benali-kerjean@recyclage-pro.test" },
  { first_name: "Bertrand", last_name: "Delcourt", email: "bertrand.delcourt@recyclage-pro.test" },
  { first_name: "Coralie", last_name: "De Sousa", email: "coralie.desousa@recyclage-pro.test" },
];

Deno.test("detectPattern: recyclage-pro.test -> first.last HIGH", () => {
  const r = detectPattern(PAPREC_SAMPLES);
  assertEquals(r.pattern, "first.last");
  assertEquals(r.tier, "high");
  assertEquals(r.confidence, 1.0);
  assertEquals(r.hits, 5);
  assertEquals(r.total, 5);
});

Deno.test("detectPattern: maison-lambert.test -> last (juste le nom)", () => {
  const samples: EmailSample[] = [
    { first_name: "Achille", last_name: "Morin", email: "morin@maison-lambert.test" },
    { first_name: "Damien", last_name: "Roche", email: "roche@maison-lambert.test" },
    { first_name: "Hugo", last_name: "Guerin", email: "guerin@maison-lambert.test" },
    { first_name: "Manon", last_name: "Lemoine", email: "lemoine@maison-lambert.test" },
  ];
  const r = detectPattern(samples);
  assertEquals(r.pattern, "last");
  assertEquals(r.tier, "high");
  assertEquals(r.confidence, 1.0);
});

Deno.test("detectPattern: reseau-telecom.test -> f.last (initial + nom)", () => {
  const samples: EmailSample[] = [
    { first_name: "Anis", last_name: "LABBE", email: "a.labbe@reseau-telecom.test" },
    { first_name: "Aubry", last_name: "Brossard", email: "a.brossard@reseau-telecom.test" },
    { first_name: "Gauthier", last_name: "Cordier", email: "g.cordier@reseau-telecom.test" },
  ];
  const r = detectPattern(samples);
  assertEquals(r.pattern, "f.last");
  assertEquals(r.tier, "high");
});

Deno.test("detectPattern: produits-conso.test -> last.f (pattern exotique)", () => {
  const samples: EmailSample[] = [
    { first_name: "Adrien", last_name: "Marchal", email: "marchal.a@produits-conso.test" },
    { first_name: "Antoine", last_name: "Rigaud", email: "rigaud.a@produits-conso.test" },
    { first_name: "Cécile", last_name: "Vasseur", email: "vasseur.c@produits-conso.test" },
    { first_name: "Cédric", last_name: "Remy", email: "remy.c@produits-conso.test" },
  ];
  const r = detectPattern(samples);
  assertEquals(r.pattern, "last.f");
  assertEquals(r.tier, "high");
});

Deno.test("detectPattern: pattern mixte 73% -> SKIP (sous le seuil 85%)", () => {
  // 11 first.last + 3 first + 1 autre = 11/15 = 73%. Avec le seuil
  // remonte a 0.85 (cf TIER_THRESHOLDS.medium), on tombe en skip.
  const samples: EmailSample[] = [
    ...Array.from({ length: 11 }, (_, i) => ({
      first_name: `User${i}`,
      last_name: `Doe${i}`,
      email: `user${i}.doe${i}@x.com`,
    })),
    { first_name: "Astrid", last_name: "Dupont", email: "astrid@x.com" },
    { first_name: "Paul", last_name: "Martin", email: "paul@x.com" },
    { first_name: "Sara", last_name: "Cohen", email: "sara@x.com" },
    { first_name: "Camille", last_name: "Duval", email: "cr@x.com" },
  ];
  const r = detectPattern(samples);
  assertEquals(r.pattern, "first.last");
  assertEquals(r.tier, "skip");
  assertEquals(r.hits, 11);
  assertEquals(r.total, 15);
});

Deno.test("detectPattern: 86% -> HIGH (juste au-dessus du seuil)", () => {
  // 12 first.last + 2 autres = 12/14 = 85.7% -> high
  const samples: EmailSample[] = [
    ...Array.from({ length: 12 }, (_, i) => ({
      first_name: `User${i}`,
      last_name: `Doe${i}`,
      email: `user${i}.doe${i}@x.com`,
    })),
    { first_name: "Astrid", last_name: "Dupont", email: "astrid@x.com" },
    { first_name: "Paul", last_name: "Martin", email: "paul@x.com" },
  ];
  const r = detectPattern(samples);
  assertEquals(r.pattern, "first.last");
  assertEquals(r.tier, "high");
});

Deno.test("detectPattern: bruit total -> SKIP", () => {
  const samples: EmailSample[] = [
    { first_name: "A", last_name: "B", email: "totally-random@x.com" },
    { first_name: "C", last_name: "D", email: "weird@x.com" },
    { first_name: "E", last_name: "F", email: "ef.gg.hh@x.com" },
  ];
  const r = detectPattern(samples);
  assertEquals(r.tier, "skip");
});

Deno.test("detectPattern: empty samples -> null", () => {
  const r = detectPattern([]);
  assertEquals(r.pattern, null);
  assertEquals(r.tier, "skip");
  assertEquals(r.confidence, 0);
});

Deno.test("detectPattern: ignore samples avec champs manquants", () => {
  // Note 2026-05 : depuis l'ajout du filtre isUsableSample, les first/last de
  // moins de 2 chars sont aussi ignores (data scrape tronquee). On utilise
  // donc des noms a 2 chars minimum pour ce test de couverture des nulls.
  const samples: EmailSample[] = [
    { first_name: "Marie", last_name: null, email: "marie@x.com" }, // ignore (null)
    { first_name: null, last_name: "Dupont", email: "dupont@x.com" }, // ignore (null)
    { first_name: "Al", last_name: "Bo", email: "al.bo@x.com" },
    { first_name: "Co", last_name: "Du", email: "co.du@x.com" },
  ];
  const r = detectPattern(samples);
  assertEquals(r.pattern, "first.last");
  assertEquals(r.total, 2); // les 2 lignes completes uniquement
  assertEquals(r.confidence, 1.0);
});

Deno.test("detectPattern: secondary detecte si plusieurs patterns coexistent", () => {
  const samples: EmailSample[] = [
    { first_name: "Marie", last_name: "Dupont", email: "marie.dupont@x.com" },
    { first_name: "Paul", last_name: "Martin", email: "paul.martin@x.com" },
    { first_name: "Anne", last_name: "Bernard", email: "anne.bernard@x.com" },
    // Sara : pattern "first" seul (cas legacy/exec)
    { first_name: "Sara", last_name: "Cohen", email: "sara@x.com" },
  ];
  const r = detectPattern(samples);
  assertEquals(r.pattern, "first.last");
  assertEquals(r.secondary?.pattern, "first");
  assertEquals(r.secondary?.hits, 1);
});

// ─── buildEmail ─────────────────────────────────────────────────────────────

Deno.test("buildEmail: first.last accents + tirets preserves", () => {
  assertEquals(buildEmail("first.last", "Marie", "Dupont", "x.com"), "marie.dupont@x.com");
  assertEquals(buildEmail("first.last", "Anaïs", "Benali-Kerjean", "recyclage-pro.test"), "anais.benali-kerjean@recyclage-pro.test");
  assertEquals(buildEmail("first.last", "Jean-Pierre", "Le Bras", "x.com"), "jean-pierre.lebras@x.com");
});

Deno.test("buildEmail: f.last", () => {
  assertEquals(buildEmail("f.last", "Marie", "Dupont", "x.com"), "m.dupont@x.com");
});

Deno.test("buildEmail: last.f (exotique)", () => {
  assertEquals(buildEmail("last.f", "Marie", "Dupont", "produits-conso.test"), "dupont.m@produits-conso.test");
});

Deno.test("buildEmail: last (maison-lambert)", () => {
  assertEquals(buildEmail("last", "Marie", "Dupont", "maison-lambert.test"), "dupont@maison-lambert.test");
});

Deno.test("buildEmail: input incomplet -> null", () => {
  assertEquals(buildEmail("first.last", "", "Dupont", "x.com"), null);
  assertEquals(buildEmail("first.last", "Marie", "", "x.com"), null);
  assertEquals(buildEmail("first.last", "Marie", "Dupont", ""), null);
  assertEquals(buildEmail("first.last", null, "Dupont", "x.com"), null);
});

Deno.test("buildEmail: domaine clean (strip @ leader / case)", () => {
  assertEquals(buildEmail("first.last", "Marie", "Dupont", "@X.COM"), "marie.dupont@x.com");
  assertEquals(buildEmail("first.last", "Marie", "Dupont", "  X.COM  "), "marie.dupont@x.com");
});

// ─── Robustesse face aux donnees polluees (cf bug Distrib-Elec 2026-05) ────────────
// Contexte : sur 57 emails @distrib-elec.test, le detecteur tombait a 80.7% a cause
// de 7 lignes pourries (initiales, noms inverses, dash↔space, nom compose
// tronque), alors que le pattern reel est first.last >92%. Tests pour valider
// que ces lignes sont desormais correctement gerees.

Deno.test("detectPattern: ignore samples avec first OU last < 2 chars (donnee scrape tronquee)", () => {
  const samples: EmailSample[] = [
    { first_name: "Marie", last_name: "Dupont", email: "marie.dupont@x.com" },
    { first_name: "Paul", last_name: "Martin", email: "paul.martin@x.com" },
    { first_name: "Anne", last_name: "Bernard", email: "anne.bernard@x.com" },
    // Lignes a ignorer (samples polluants)
    { first_name: "A", last_name: "H", email: "ahamdoun@x.com" },
    { first_name: "Meh", last_name: "T", email: "meh.t@x.com" },
  ];
  const r = detectPattern(samples);
  assertEquals(r.pattern, "first.last");
  assertEquals(r.total, 3); // les 2 samples polluants ignores
  assertEquals(r.hits, 3);
  assertEquals(r.confidence, 1.0);
  assertEquals(r.tier, "high");
});

Deno.test("detectPattern: ignore samples avec first OU last terminant par '.' (initiale)", () => {
  // "LAURENT F." (last = "F." = vraisemblablement initiale tronquee)
  // "julien T." idem.
  const samples: EmailSample[] = [
    { first_name: "Marie", last_name: "Dupont", email: "marie.dupont@x.com" },
    { first_name: "Paul", last_name: "Martin", email: "paul.martin@x.com" },
    { first_name: "LAURENT", last_name: "F.", email: "laurent.foulon@x.com" },
    { first_name: "julien", last_name: "T.", email: "julien.t.@x.com" },
  ];
  const r = detectPattern(samples);
  assertEquals(r.total, 2);
  assertEquals(r.pattern, "first.last");
  assertEquals(r.confidence, 1.0);
});

Deno.test("detectPattern: tolere dash <-> space (Marie Laure / marie-laure)", () => {
  // "Marie Laure" (avec espace) → email "marie-laure.lemarec" (avec tiret).
  // Sans tolerance, ce sample est un miss → tire la confidence vers le bas.
  const samples: EmailSample[] = [
    { first_name: "Marie", last_name: "Dupont", email: "marie.dupont@x.com" },
    { first_name: "Paul", last_name: "Martin", email: "paul.martin@x.com" },
    { first_name: "Anne", last_name: "Bernard", email: "anne.bernard@x.com" },
    { first_name: "Marie Laure", last_name: "LEMAREC", email: "marie-laure.lemarec@x.com" },
  ];
  const r = detectPattern(samples);
  assertEquals(r.pattern, "first.last");
  assertEquals(r.hits, 4);
  assertEquals(r.total, 4);
  assertEquals(r.confidence, 1.0);
});

Deno.test("detectPattern: tolere dash <-> space inverse (Jean-Pierre / jean pierre dans email)", () => {
  // Cas symetrique : first avec tiret, email avec espace (rare mais possible).
  const samples: EmailSample[] = [
    { first_name: "Marie", last_name: "Dupont", email: "marie.dupont@x.com" },
    { first_name: "Jean-Pierre", last_name: "Bras", email: "jean pierre.bras@x.com" },
    { first_name: "Paul", last_name: "Martin", email: "paul.martin@x.com" },
  ];
  const r = detectPattern(samples);
  assertEquals(r.pattern, "first.last");
  assertEquals(r.hits, 3);
  assertEquals(r.total, 3);
});

Deno.test("detectPattern: tolere espace supprime dans first compose (marie laure -> marielaure)", () => {
  // Variante : "Marie Laure" stripee dans l'email (marielaure.lemarec).
  const samples: EmailSample[] = [
    { first_name: "Marie", last_name: "Dupont", email: "marie.dupont@x.com" },
    { first_name: "Paul", last_name: "Martin", email: "paul.martin@x.com" },
    { first_name: "Marie Laure", last_name: "LEMAREC", email: "marielaure.lemarec@x.com" },
  ];
  const r = detectPattern(samples);
  assertEquals(r.pattern, "first.last");
  assertEquals(r.hits, 3);
  assertEquals(r.confidence, 1.0);
});

Deno.test("detectPattern: detecte swap first/last quand source a les noms inverses", () => {
  // Cas Distrib-Elec: "Colbert / Christian / ccolbert@distrib-elec.test" -> noms inverses dans
  // l'import. Christian est en realite le prenom, Colbert le nom.
  // Le pattern reel = flast (c+vabres). Sans tolerance swap, c'est un miss.
  const samples: EmailSample[] = [
    { first_name: "Caroline", last_name: "Mardaud", email: "cmardaud@x.com" }, // flast normal
    { first_name: "David", last_name: "Valette", email: "dvalette@x.com" },        // flast normal
    { first_name: "Karine", last_name: "ROUX", email: "kroux@x.com" },         // flast normal
    { first_name: "Colbert", last_name: "Christian", email: "ccolbert@x.com" },  // flast swapped
    { first_name: "Brunet", last_name: "Hamdi", email: "hbrunet@x.com" },  // flast swapped
  ];
  const r = detectPattern(samples);
  assertEquals(r.pattern, "flast");
  // Les 5 samples comptent (normaux + swap detecte)
  assertEquals(r.hits, 5);
  assertEquals(r.total, 5);
});

Deno.test("detectPattern: pattern first-last (tiret) x.com type", () => {
  // Vrai cas prod (x.com) : pattern firstname-lastname@x.com
  const samples: EmailSample[] = [
    { first_name: "Adrien", last_name: "Gallou", email: "adrien-gallou@x.com" },
    { first_name: "Morgan", last_name: "Tanguy", email: "morgan-tanguy@x.com" },
    { first_name: "Aline", last_name: "LEFEBVRE", email: "aline-lefebvre@x.com" },
    { first_name: "Benjamin", last_name: "MARTIN", email: "benjamin-martin@x.com" },
  ];
  const r = detectPattern(samples);
  assertEquals(r.pattern, "first-last");
  assertEquals(r.tier, "high");
  assertEquals(r.confidence, 1.0);
});

Deno.test("buildEmail: first-last", () => {
  assertEquals(buildEmail("first-last", "Marie", "Dupont", "x.com"), "marie-dupont@x.com");
  assertEquals(buildEmail("first-last", "Jean-Pierre", "Le Bras", "x.com"), "jean-pierre-lebras@x.com");
});

Deno.test("detectPattern: cas Distrib-Elec reel (57 samples) -> first.last HIGH", () => {
  // Reproduit exactement la data prod constatee le 11/05/2026.
  // Sans les ameliorations : 46/57 = 80.7% -> skip.
  // Avec : 7 lignes polluees skip OU detectees via tolerance -> high.
  const samples: EmailSample[] = [
    { first_name: "A", last_name: "H", email: "ahalvin@distrib-elec.test" }, // pollue, skip
    { first_name: "Alain", last_name: "VALLIER", email: "alain.vallier@distrib-elec.test" },
    { first_name: "Anne Charlotte", last_name: "BERNIER", email: "anne charlotte.bernier@distrib-elec.test" },
    { first_name: "Antonio", last_name: "Ferrand", email: "antonio.ferrand@distrib-elec.test" },
    { first_name: "Arnaud", last_name: "GOSSELIN", email: "arnaud.gosselin@distrib-elec.test" },
    { first_name: "Aurélien", last_name: "Royer", email: "aurelien.royer@distrib-elec.test" },
    { first_name: "BENJAMIN", last_name: "DELAUNAY", email: "benjamin.delaunay@distrib-elec.test" },
    { first_name: "Brice", last_name: "Tessier", email: "brice.tessier@distrib-elec.test" },
    { first_name: "Caroline", last_name: "Mardaud", email: "cmardaud@distrib-elec.test" }, // flast
    { first_name: "Clément", last_name: "Rouvel", email: "clement.rouvel@distrib-elec.test" },
    { first_name: "Colbert", last_name: "Christian", email: "ccolbert@distrib-elec.test" }, // swap flast
    { first_name: "Damien", last_name: "Perrault", email: "damien.perrault@distrib-elec.test" },
    { first_name: "Damien", last_name: "LENORMAND", email: "damien.lenormand@distrib-elec.test" },
    { first_name: "Darcy", last_name: "Duvivier", email: "darcy.duvivier@distrib-elec.test" },
    { first_name: "Davy", last_name: "Carpentier", email: "davy.carpentier@distrib-elec.test" },
    { first_name: "David", last_name: "Valette", email: "dvalette@distrib-elec.test" }, // flast
    { first_name: "Didier", last_name: "GAILLARD", email: "didier.gaillard@distrib-elec.test" },
    { first_name: "Fabien", last_name: "Maurin", email: "fabien.maurin@distrib-elec.test" },
    { first_name: "Fabien", last_name: "Jouvet", email: "fabien.jouvet@distrib-elec.test" },
    { first_name: "Florian", last_name: "Sabatier", email: "florian.sabatier@distrib-elec.test" },
    { first_name: "Franck", last_name: "RIVALS", email: "franck.rivals@distrib-elec.test" },
    { first_name: "Brunet", last_name: "Hamdi", email: "hbrunet@distrib-elec.test" }, // swap flast
    { first_name: "Issam", last_name: "Lacombe", email: "issam.lacombe@distrib-elec.test" },
    { first_name: "Jeremy", last_name: "Tourret", email: "jeremy.tourret@distrib-elec.test" },
    { first_name: "Jerome", last_name: "CASSIN", email: "jerome.cassin@distrib-elec.test" },
    { first_name: "Moreaud", last_name: "Jean - Charles", email: "jmoreaud@distrib-elec.test" }, // swap flast
    { first_name: "Jonathan", last_name: "Chauvin", email: "jonathan.chauvin@distrib-elec.test" },
    { first_name: "Jose", last_name: "Delorme", email: "jose.delorme@distrib-elec.test" },
    { first_name: "julien", last_name: "T.", email: "julien.t.@distrib-elec.test" }, // pollue, skip
    { first_name: "Karine", last_name: "ROUX", email: "kroux@distrib-elec.test" }, // flast
    { first_name: "LAURENT", last_name: "PELLETIER", email: "laurent.pelletier@distrib-elec.test" },
    { first_name: "Laurent", last_name: "DUMAS", email: "laurent.dumas@distrib-elec.test" },
    { first_name: "Luc", last_name: "BLANCHET", email: "luc.blanchet@distrib-elec.test" },
    { first_name: "Maël", last_name: "LECLERC", email: "mael.leclerc@distrib-elec.test" },
    { first_name: "Marc", last_name: "FAURE", email: "marc.faure@distrib-elec.test" },
    { first_name: "Marco", last_name: "Montagne", email: "marco.montagne@distrib-elec.test" },
    { first_name: "Marie Laure", last_name: "LEMAREC", email: "marie-laure.lemarec@distrib-elec.test" }, // dash<->space
    { first_name: "MATESO", last_name: "Bryan", email: "mateso.bryan@distrib-elec.test" },
    { first_name: "Mathieu", last_name: "Godefroy", email: "mathieu.godefroy@distrib-elec.test" },
    { first_name: "maxime", last_name: "verdier", email: "maxime.verdier@distrib-elec.test" },
    { first_name: "Michel", last_name: "Garnier", email: "michel.garnier@distrib-elec.test" },
    { first_name: "Mickael", last_name: "Olivier", email: "mickael.olivier@distrib-elec.test" },
    { first_name: "Mikael", last_name: "Barbier", email: "mikael.barbier@distrib-elec.test" },
    { first_name: "Mohamed", last_name: "Ledoux", email: "mohamed.ledoux@distrib-elec.test" },
    { first_name: "Nicolas", last_name: "Masson", email: "nicolas.masson@distrib-elec.test" },
    { first_name: "oliveira", last_name: "david", email: "oliveira.david@distrib-elec.test" },
    { first_name: "Olivier", last_name: "RENAUD", email: "olivier.renaud@distrib-elec.test" },
    { first_name: "Patricia", last_name: "Laurent - Fabre", email: "patricia.laurent@distrib-elec.test" }, // tronque
    { first_name: "Philippe", last_name: "Delattre", email: "philippe.delattre@distrib-elec.test" },
    { first_name: "pierre", last_name: "poirier", email: "pierre.poirier@distrib-elec.test" },
    { first_name: "Pierre", last_name: "BAUDRY-LESTRADE", email: "pierre.baudry@distrib-elec.test" }, // tronque
    { first_name: "Quentin", last_name: "COLLET", email: "qcollet@distrib-elec.test" }, // flast
    { first_name: "Quentin", last_name: "Maillard", email: "quentin.maillard@distrib-elec.test" },
    { first_name: "Romain", last_name: "Arnoux", email: "romain.arnoux@distrib-elec.test" },
    { first_name: "Sebastien", last_name: "Chevrier", email: "sebastien.chevrier@distrib-elec.test" },
    { first_name: "Sylvain", last_name: "Prevost", email: "sylvain.prevost@distrib-elec.test" },
    { first_name: "Berthier", last_name: "Luc", email: "berthier.luc@distrib-elec.test" }, // swap (1.last)? non en fait reverse mais first.last matche quand meme
  ];
  const r = detectPattern(samples);
  assertEquals(r.pattern, "first.last");
  assertEquals(r.tier, "high");
  // Avec ameliorations : 55 samples retenus (2 polluants skip), >= 85% sur first.last
  // 47 first.last (incluant les 2 cas dash<->space tolere) + 6 flast (4 normaux + 2 swap)
  // + 2 nom compose tronque non matche = 47/53 = 88.7%
  // Selon le decoupage exact, on peut etre entre 85% et 92%, mais TOUJOURS >= 85% (high)
});
