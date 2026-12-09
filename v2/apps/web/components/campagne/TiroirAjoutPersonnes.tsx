'use client';

import { useMemo, useState, useTransition, type ClipboardEvent } from 'react';
import Link from 'next/link';
import { texteVerificationEnCours } from '../contact/verification-adresses-texte';
import { useRouter } from 'next/navigation';
import { useFormatter, useTranslations } from 'next-intl';
import { parseCsv, type ParsedRows } from '@jay-reach/core/import/parse.js';
import { suggestMapping } from '@jay-reach/core/import/mapping.js';
import { Bouton, Champ, Puce, Tiroir } from '../ui';
import { CaseACocher } from '../sources/CaseACocher';
import {
  actionAjouterPersonnes,
  actionApercuAjout,
  type ResultatApercuAjout,
} from '../../app/actions/ajout-manuel';
import {
  adresseCourte,
  CHAMPS_CSV_TIROIR,
  eclaterCollage,
  fauteProfil,
  leadsDesProfils,
  leadsDuCsv,
  mappageTiroir,
  MAX_LIGNES_TIROIR,
  type ChampCsvTiroir,
  type LeadSaisi,
  type LigneProfil,
} from './ajout-personnes';

export type OngletAjout = 'profils' | 'formulaire' | 'csv';

export interface TiroirAjoutPersonnesProps {
  campagneId: string;
  ongletInitial: OngletAjout;
  /** Profils encore lisibles cette semaine (`lecturesProfilRestantes`), réserve déjà retirée. */
  lecturesRestantes: number;
  reserve: number;
  /** Lien de fermeture : la page sans `?ajout=`. */
  fermerHref: string;
  /** Réglage de vérification des adresses de l'organisation (lu côté serveur par la page). */
  verification: { active: boolean; cleReoon: boolean };
}

type Apercu = Extract<ResultatApercuAjout, { ok: true }>;
type LigneApercu = Apercu['lignes'][number];
type Formulaire = { prenom: string; nom: string; entreprise: string; titre: string; email: string; linkedinUrl: string; postUrl: string };

const FORMULAIRE_VIDE: Formulaire = { prenom: '', nom: '', entreprise: '', titre: '', email: '', linkedinUrl: '', postUrl: '' };

/**
 * Tiroir « Ajouter des personnes » (maquette `maquettes/ajout-manuel/`) : saisie (profils, formulaire ou fichier),
 * puis aperçu classé par le serveur, puis ajout. Rien n'est écrit avant le bouton d'ajout ; le serveur refait le
 * classement et ne croit pas la case « Ajouter quand même » sur parole.
 */
export function TiroirAjoutPersonnes({ campagneId, ongletInitial, lecturesRestantes, reserve, fermerHref, verification }: TiroirAjoutPersonnesProps) {
  const t = useTranslations('ajoutManuel');
  const tVerif = useTranslations('verificationAdresses');
  const tChamps = useTranslations('campagne.sources.drawer.csvFields');
  const format = useFormatter();
  const router = useRouter();
  const [pending, startTransition] = useTransition();

  const [onglet, setOnglet] = useState<OngletAjout>(ongletInitial);
  const [lignes, setLignes] = useState<LigneProfil[]>([]);
  const [nouvelle, setNouvelle] = useState<LigneProfil>({ profil: '', post: '' });
  const [formulaire, setFormulaire] = useState<Formulaire>(FORMULAIRE_VIDE);
  const [fichier, setFichier] = useState<{ nom: string; parsed: ParsedRows } | null>(null);
  const [mappage, setMappage] = useState<Partial<Record<string, ChampCsvTiroir>>>({});

  const [apercu, setApercu] = useState<{ leads: LeadSaisi[]; resultat: Apercu } | null>(null);
  const [forcer, setForcer] = useState<Set<string>>(new Set());
  const [erreur, setErreur] = useState<string | null>(null);
  const [faireVerifier, setFaireVerifier] = useState(verification.active && verification.cleReoon);
  const [erreursLeads, setErreursLeads] = useState<string[]>([]);
  // Échec partiel : les leads enregistrés ont pu partir en vérification, on le dit tant que le tiroir reste ouvert.
  const [verificationPartielle, setVerificationPartielle] = useState<string | null>(null);

  const toutesLignes = nouvelle.profil.trim() !== '' ? [...lignes, nouvelle] : lignes;
  const fautes = toutesLignes.map((l) => fauteProfil(l.profil));
  const leadsProfils = leadsDesProfils(toutesLignes);
  const csv = useMemo(() => (fichier ? leadsDuCsv(fichier.parsed, mappage) : null), [fichier, mappage]);
  const csvTropGrand = (fichier?.parsed.rows.length ?? 0) > MAX_LIGNES_TIROIR;

  const leadsSaisis: LeadSaisi[] = (() => {
    if (onglet === 'profils') return leadsProfils;
    if (onglet === 'csv') return csvTropGrand ? [] : (csv?.leads ?? []);
    const f = formulaire;
    if (f.email.trim() === '' && f.linkedinUrl.trim() === '') return [];
    const lead: LeadSaisi = {};
    (Object.keys(f) as (keyof Formulaire)[]).forEach((k) => {
      if (f[k].trim() !== '') lead[k] = f[k].trim();
    });
    return [lead];
  })();
  const saisieBloquee =
    leadsSaisis.length === 0 ||
    leadsSaisis.length > MAX_LIGNES_TIROIR ||
    (onglet === 'profils' && fautes.some((f) => f !== null)) ||
    (onglet === 'formulaire' && fauteProfil(formulaire.linkedinUrl) !== null);

  function fermer() {
    router.push(fermerHref, { scroll: false });
  }

  function message(res: { messageKey: string }): string {
    return t(res.messageKey.replace(/^ajoutManuel\./, ''));
  }

  function verifier() {
    if (saisieBloquee) return;
    const leads = leadsSaisis;
    setErreur(null);
    startTransition(async () => {
      const res = await actionApercuAjout(campagneId, leads);
      if (!res.ok) {
        setErreur(message(res));
        return;
      }
      setForcer(new Set());
      setErreursLeads([]);
      setVerificationPartielle(null);
      setApercu({ leads, resultat: res });
    });
  }

  function ajouter() {
    if (!apercu) return;
    setErreur(null);
    startTransition(async () => {
      const res = await actionAjouterPersonnes(campagneId, apercu.leads, [...forcer], faireVerifier);
      if (!res.ok) {
        setErreur(message(res));
        return;
      }
      if (res.erreurs.length > 0) {
        // Le reste du lot est enregistré : on le dit, et on garde le tiroir ouvert sur les personnes en échec.
        // `actionAjouterPersonnes` revalide déjà la page : le bloc « Ajouts en cours » se met à jour sans refresh.
        setErreursLeads(res.erreurs.map((e) => e.cle));
        setVerificationPartielle(texteVerificationEnCours(tVerif, res.adressesEnVerification, res.delaiVerificationJours));
        return;
      }
      const sep = fermerHref.includes('?') ? '&' : '?';
      // Le délai de vérification se lit sur la page, avec le compte des inscrits : il part dans l'adresse.
      const verif = (res.adressesEnVerification ?? 0) > 0 ? `&verif=${res.adressesEnVerification}${res.delaiVerificationJours != null ? `&delai=${res.delaiVerificationJours}` : ''}` : '';
      router.push(`${fermerHref}${sep}ajoutes=${res.inscrits}&attente=${res.enAttente}${verif}`, { scroll: false });
    });
  }

  // --- Saisie ligne à ligne -------------------------------------------------

  function changerLigne(i: number, champ: keyof LigneProfil, valeur: string) {
    setLignes((ls) => ls.map((l, j) => (j === i ? { ...l, [champ]: valeur } : l)));
  }

  function collerProfils(e: ClipboardEvent<HTMLInputElement>, i: number | null) {
    const texte = e.clipboardData.getData('text');
    if (!/\r?\n/.test(texte.trim())) return;
    e.preventDefault();
    const eclatees = eclaterCollage(texte);
    if (i === null) {
      setLignes((ls) => [...ls, ...eclatees]);
      setNouvelle({ profil: '', post: '' });
    } else {
      setLignes((ls) => [...ls.slice(0, i), ...eclatees, ...ls.slice(i + 1)]);
    }
  }

  function validerNouvelle() {
    if (nouvelle.profil.trim() === '') return;
    setLignes((ls) => [...ls, nouvelle]);
    setNouvelle({ profil: '', post: '' });
  }

  function texteFaute(f: ReturnType<typeof fauteProfil>): string | null {
    if (f === 'entreprise') return t('profils.erreurEntreprise');
    if (f === 'pas_un_profil') return t('profils.erreurProfil');
    return null;
  }

  // --- Fichier --------------------------------------------------------------

  async function choisirFichier(e: React.ChangeEvent<HTMLInputElement>) {
    const f = e.target.files?.[0];
    if (!f) return;
    const parsed = parseCsv(await f.text());
    setFichier({ nom: f.name, parsed });
    setMappage(mappageTiroir(suggestMapping(parsed.headers)));
  }

  function changerMappage(colonne: string, champ: string) {
    setMappage((m) => {
      const copie = { ...m };
      if (champ === '') delete copie[colonne];
      else copie[colonne] = champ as ChampCsvTiroir;
      return copie;
    });
  }

  // --- Aperçu ---------------------------------------------------------------

  const groupes = useMemo(() => {
    const g = { ajoutable: [] as LigneApercu[], ailleurs: [] as LigneApercu[], ici: [] as LigneApercu[], refuse: [] as LigneApercu[] };
    for (const l of apercu?.resultat.lignes ?? []) {
      if (l.classe.etat === 'ajoutable') g.ajoutable.push(l);
      else if (l.classe.etat === 'deja_ailleurs') g.ailleurs.push(l);
      else if (l.classe.etat === 'deja_ici') g.ici.push(l);
      else g.refuse.push(l);
    }
    return g;
  }, [apercu]);
  const aAjouter = groupes.ajoutable.length + groupes.ailleurs.filter((l) => forcer.has(l.cle)).length;

  function nomDe(l: LigneApercu): string {
    const nom = [l.lead.prenom, l.lead.nom].filter(Boolean).join(' ');
    return nom !== '' ? nom : adresseCourte(l.lead.linkedinUrl ?? l.lead.email ?? l.cle);
  }

  function sousTitre(l: LigneApercu): string | null {
    const nom = [l.lead.prenom, l.lead.nom].filter(Boolean).join(' ');
    if (nom === '') return null;
    return l.lead.linkedinUrl ? adresseCourte(l.lead.linkedinUrl) : (l.lead.email ?? null);
  }

  function date(iso: string): string {
    return format.dateTime(new Date(iso), { day: 'numeric', month: 'short' });
  }

  function texteRefus(l: LigneApercu): string {
    const c = l.classe;
    if (c.etat !== 'refuse') return '';
    if (c.motif === 'a_repondu') return c.date ? t('apercu.motifs.a_repondu', { date: date(c.date) }) : t('apercu.motifs.a_reponduSansDate');
    return t(`apercu.motifs.${c.motif}`);
  }

  function basculer(cle: string, coche: boolean) {
    setForcer((s) => {
      const copie = new Set(s);
      if (coche) copie.add(cle);
      else copie.delete(cle);
      return copie;
    });
  }

  // --- Rendu ----------------------------------------------------------------

  const piedSaisie = (
    <>
      <span />
      <div className="jr-carte-h-actions">
        <Bouton variante="discret" onClick={fermer}>
          {t('annuler')}
        </Bouton>
        <Bouton variante="principal" onClick={verifier} disabled={pending || saisieBloquee}>
          {onglet === 'profils'
            ? t('profils.verifier', { n: leadsSaisis.length })
            : onglet === 'csv'
              ? t('csv.verifier', { n: leadsSaisis.length })
              : t('formulaire.verifier')}
        </Bouton>
      </div>
    </>
  );

  const piedApercu = (
    <>
      <span />
      <div className="jr-carte-h-actions">
        <Bouton onClick={() => setApercu(null)} disabled={pending}>
          {t('apercu.modifier')}
        </Bouton>
        <Bouton variante="principal" onClick={ajouter} disabled={pending || aAjouter === 0 || erreursLeads.length > 0}>
          {t('apercu.ajouter', { n: aAjouter })}
        </Bouton>
      </div>
    </>
  );

  return (
    <Tiroir
      ouvert
      taille="large"
      onFermer={fermer}
      libelleFermer={t('fermer')}
      titre={t('titre')}
      description={t('intro')}
      pied={apercu ? piedApercu : piedSaisie}
    >
      {!apercu && (
        <div className="jr-onglets-tiroir" role="tablist" aria-label={t('titre')}>
          {(['profils', 'formulaire', 'csv'] as const).map((o) => (
            <button key={o} type="button" role="tab" aria-selected={onglet === o} onClick={() => setOnglet(o)}>
              {t(`onglets.${o}`)}
            </button>
          ))}
        </div>
      )}

      {!apercu && onglet === 'profils' && (
        <>
          <p className="jr-lectures">
            <span>{t.rich('lecturesRestantes', { n: lecturesRestantes, b: (c) => <b>{c}</b> })}</span>
            <span className="reserve">{t('lecturesReserve', { reserve })}</span>
          </p>
          <div className="jr-saisie-profils">
            <div className="tete" aria-hidden="true">
              <span>{t('profils.colProfil')}</span>
              <span>{t('profils.colPost')}</span>
              <span />
            </div>
            {lignes.map((l, i) => {
              const faute = texteFaute(fautes[i] ?? null);
              return (
                <div className="ligne" key={i}>
                  <label className={faute ? 'jr-champ erreur' : 'jr-champ'}>
                    <input
                      value={l.profil}
                      aria-label={t('profils.profil', { n: i + 1 })}
                      aria-invalid={faute ? true : undefined}
                      onChange={(e) => changerLigne(i, 'profil', e.target.value)}
                      onPaste={(e) => collerProfils(e, i)}
                    />
                  </label>
                  <label className="jr-champ">
                    <input
                      value={l.post}
                      placeholder={t('profils.nouveauPost')}
                      aria-label={t('profils.post', { n: i + 1 })}
                      onChange={(e) => changerLigne(i, 'post', e.target.value)}
                    />
                  </label>
                  <button
                    type="button"
                    className="retirer"
                    aria-label={t('profils.retirerLigne', { n: i + 1 })}
                    onClick={() => setLignes((ls) => ls.filter((_, j) => j !== i))}
                  >
                    ×
                  </button>
                  {faute && <p className="jr-aide-erreur erreur-ligne">{faute}</p>}
                </div>
              );
            })}
            <div className="ligne">
              <label className={texteFaute(fauteProfil(nouvelle.profil)) ? 'jr-champ erreur' : 'jr-champ'}>
                <input
                  value={nouvelle.profil}
                  placeholder={t('profils.nouveauProfil')}
                  aria-label={t('profils.nouveauProfilLibelle')}
                  onChange={(e) => setNouvelle((n) => ({ ...n, profil: e.target.value }))}
                  onPaste={(e) => collerProfils(e, null)}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter') {
                      e.preventDefault();
                      validerNouvelle();
                    }
                  }}
                />
              </label>
              <label className="jr-champ">
                <input
                  value={nouvelle.post}
                  placeholder={t('profils.nouveauPost')}
                  aria-label={t('profils.nouveauPostLibelle')}
                  onChange={(e) => setNouvelle((n) => ({ ...n, post: e.target.value }))}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter') {
                      e.preventDefault();
                      validerNouvelle();
                    }
                  }}
                />
              </label>
              <span />
              {texteFaute(fauteProfil(nouvelle.profil)) && (
                <p className="jr-aide-erreur erreur-ligne">{texteFaute(fauteProfil(nouvelle.profil))}</p>
              )}
            </div>
          </div>
          <p className="jr-aide">{t('profils.aide')}</p>
          {leadsProfils.length > MAX_LIGNES_TIROIR && (
            <p className="jr-aide-erreur">{t('tropDePersonnes', { max: MAX_LIGNES_TIROIR })}</p>
          )}
        </>
      )}

      {!apercu && onglet === 'formulaire' && (
        <form className="jr-formulaire" onSubmit={(e) => { e.preventDefault(); verifier(); }}>
          <div className="ligne">
            <Champ libelle={t('formulaire.prenom')}>
              <input value={formulaire.prenom} autoComplete="off" onChange={(e) => setFormulaire((f) => ({ ...f, prenom: e.target.value }))} />
            </Champ>
            <Champ libelle={t('formulaire.nom')}>
              <input value={formulaire.nom} autoComplete="off" onChange={(e) => setFormulaire((f) => ({ ...f, nom: e.target.value }))} />
            </Champ>
          </div>
          <div className="ligne">
            <Champ libelle={t('formulaire.entreprise')}>
              <input value={formulaire.entreprise} autoComplete="off" onChange={(e) => setFormulaire((f) => ({ ...f, entreprise: e.target.value }))} />
            </Champ>
            <Champ libelle={t('formulaire.poste')}>
              <input value={formulaire.titre} autoComplete="off" onChange={(e) => setFormulaire((f) => ({ ...f, titre: e.target.value }))} />
            </Champ>
          </div>
          <Champ libelle={t('formulaire.email')}>
            <input type="email" value={formulaire.email} autoComplete="off" onChange={(e) => setFormulaire((f) => ({ ...f, email: e.target.value }))} />
          </Champ>
          <Champ libelle={t('formulaire.profil')} erreur={texteFaute(fauteProfil(formulaire.linkedinUrl))}>
            <input
              value={formulaire.linkedinUrl}
              placeholder="linkedin.com/in/…"
              autoComplete="off"
              onChange={(e) => setFormulaire((f) => ({ ...f, linkedinUrl: e.target.value }))}
            />
          </Champ>
          <Champ libelle={t('formulaire.post')}>
            <input
              value={formulaire.postUrl}
              placeholder="linkedin.com/posts/…"
              autoComplete="off"
              onChange={(e) => setFormulaire((f) => ({ ...f, postUrl: e.target.value }))}
            />
          </Champ>
          <p className="jr-aide">{t('formulaire.aide')}</p>
          <button type="submit" hidden />
        </form>
      )}

      {!apercu && onglet === 'csv' && (
        <>
          {fichier ? (
            <div className="jr-depot">
              <div>
                <b>{fichier.nom}</b>
                <br />
                <span className="jr-secondaire">{t('csv.lignesLues', { n: fichier.parsed.rows.length })}</span>
              </div>
              <label className="jr-bouton petit">
                {t('csv.changer')}
                <input type="file" accept=".csv,text/csv" className="jr-masque" onChange={choisirFichier} />
              </label>
            </div>
          ) : (
            <div className="jr-depot">
              <span className="jr-secondaire">{t('csv.consigne', { max: MAX_LIGNES_TIROIR })}</span>
              <label className="jr-bouton petit">
                {t('csv.choisir')}
                <input type="file" accept=".csv,text/csv" className="jr-masque" onChange={choisirFichier} />
              </label>
            </div>
          )}

          {fichier && csvTropGrand && (
            <div className="jr-bandeau attention" role="status">
              {t('csv.tropDeLignes', { n: fichier.parsed.rows.length, max: MAX_LIGNES_TIROIR })}{' '}
              <Link href={`/campaigns/${campagneId}/sources`} className="jr-lien">
                {t('csv.versSources')}
              </Link>
            </div>
          )}

          {fichier && !csvTropGrand && (
            <>
              <h4>{t('csv.colonnes')}</h4>
              <div className="jr-mappage">
                {fichier.parsed.headers.map((colonne) => (
                  <div className="paire" key={colonne}>
                    <span className="col">{colonne}</span>
                    <select
                      className="jr-champ"
                      aria-label={colonne}
                      value={mappage[colonne] ?? ''}
                      onChange={(e) => changerMappage(colonne, e.target.value)}
                    >
                      <option value="">{t('csv.ignorer')}</option>
                      {CHAMPS_CSV_TIROIR.map((champ) => (
                        <option key={champ} value={champ}>
                          {tChamps(champ)}
                        </option>
                      ))}
                    </select>
                  </div>
                ))}
              </div>
              {csv && csv.sansIdentite > 0 && (
                <p className="jr-aide-erreur">{t('csv.sansIdentite', { n: csv.sansIdentite })}</p>
              )}
              <p className="jr-aide">{t('csv.aide')}</p>
            </>
          )}
        </>
      )}

      {apercu && (
        <div className="jr-apercu">
          {groupes.ajoutable.length > 0 && (
            <div className="groupe">
              <span>{t('apercu.groupes.ajoutable')}</span>
              <b>{groupes.ajoutable.length}</b>
            </div>
          )}
          {groupes.ajoutable.map((l) => (
            <div className="personne" key={l.cle}>
              <div className="qui">
                <b>{nomDe(l)}</b>
                <small>
                  {[sousTitre(l), l.lead.postUrl ? t('apercu.avecPost') : t('apercu.sansPost')].filter(Boolean).join(' · ')}
                </small>
              </div>
              {l.lead.prenom ? <Puce ton="bon">{t('apercu.prete')}</Puce> : <Puce ton="li">{t('apercu.profilALire')}</Puce>}
              {apercu.resultat.campagneNommeUnPost && !l.lead.postUrl && (
                <div className="detail attention">{t('apercu.sansPostBloque')}</div>
              )}
              {erreursLeads.includes(l.cle) && <div className="detail jr-aide-erreur">{t('erreurLead')}</div>}
            </div>
          ))}

          {groupes.ailleurs.length > 0 && (
            <div className="groupe">
              <span>{t('apercu.groupes.dejaAilleurs')}</span>
              <b>{groupes.ailleurs.length}</b>
            </div>
          )}
          {groupes.ailleurs.map((l) => {
            const c = l.classe;
            if (c.etat !== 'deja_ailleurs') return null;
            return (
              <div className="personne" key={l.cle}>
                <div className="qui">
                  <b>{nomDe(l)}</b>
                  {sousTitre(l) && <small>{sousTitre(l)}</small>}
                </div>
                <Puce ton="attention">{c.forcable ? t('apercu.aDecider') : t('apercu.enCoursAilleurs')}</Puce>
                <div className="detail">
                  {c.contacte
                    ? t('apercu.contacteeAilleurs', { date: date(c.depuis), campagne: c.campagne })
                    : t('apercu.inscriteAilleurs', { date: date(c.depuis), campagne: c.campagne })}
                  {c.forcable ? (
                    <div>
                      <CaseACocher coche={forcer.has(l.cle)} onChange={(coche) => basculer(l.cle, coche)}>
                        {t('apercu.ajouterQuandMeme')}
                      </CaseACocher>
                    </div>
                  ) : (
                    <div>{t('apercu.ecarterDabord', { campagne: c.campagne })}</div>
                  )}
                  {erreursLeads.includes(l.cle) && <div className="jr-aide-erreur">{t('erreurLead')}</div>}
                </div>
              </div>
            );
          })}

          {groupes.ici.length > 0 && (
            <div className="groupe">
              <span>{t('apercu.groupes.dejaIci')}</span>
              <b>{groupes.ici.length}</b>
            </div>
          )}
          {groupes.ici.map((l) => (
            <div className="personne inerte" key={l.cle}>
              <div className="qui">
                <b>{nomDe(l)}</b>
                {sousTitre(l) && <small>{sousTitre(l)}</small>}
              </div>
            </div>
          ))}

          {groupes.refuse.length > 0 && (
            <div className="groupe">
              <span>{t('apercu.groupes.refuse')}</span>
              <b>{groupes.refuse.length}</b>
            </div>
          )}
          {groupes.refuse.map((l) => (
            <div className="personne inerte" key={l.cle}>
              <div className="qui">
                <b>{nomDe(l)}</b>
                <small>{texteRefus(l)}</small>
              </div>
            </div>
          ))}

          {erreursLeads.length > 0 && (
            <div className="jr-bandeau erreur" role="alert">
              {t('apercu.erreurs', { n: erreursLeads.length })}
            </div>
          )}

          {verificationPartielle && (
            <div className="jr-notification bon" role="status">
              {verificationPartielle}
            </div>
          )}

          <CaseACocher coche={faireVerifier} onChange={setFaireVerifier} disabled={!verification.cleReoon}>
            {tVerif('case')}
          </CaseACocher>
          {!verification.cleReoon && (
          <small className="jr-secondaire">
            {tVerif('aideSansCle')}{' '}
            <Link href="/settings/providers" className="jr-lien">
              {tVerif('lienFournisseurs')}
            </Link>
          </small>
          )}
        </div>
      )}

      {erreur && (
        <div className="jr-notification erreur" role="alert">
          {erreur}
        </div>
      )}
    </Tiroir>
  );
}
