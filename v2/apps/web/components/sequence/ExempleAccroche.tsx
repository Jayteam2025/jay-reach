'use client';

import { useState, useTransition } from 'react';
import { useTranslations } from 'next-intl';
import { Bouton } from '../ui/Bouton';
import { actionVoirExempleAccroche, type ResultatExemple } from '../../app/actions/accroche-exemple';
import { ANGLES_ACCROCHE_CONNUS, MOTIFS_ACCROCHE_CONNUS } from '../contact/SectionPourquoiLui';

export interface ExempleAccrocheProps {
  readonly campagneId: string;
  /** Une invitation n'a pas de corps dans le tiroir : le bloc n'existe que pour ces deux canaux. */
  readonly canal: 'email' | 'linkedin_message';
  /** Le texte EN COURS d'édition, pas la version enregistrée. */
  readonly corps: string;
  readonly sujet: string;
}

type Personne = Extract<ResultatExemple, { etat: 'ecrit' }>['personne'];

/** Au plus autant d'exclusions que l'action en accepte. */
const MONTRES_MAX = 50;

/**
 * Les inscriptions déjà montrées après une réponse : « Un autre » les cumule, « Voir » repart de zéro.
 * Une réponse sans personne (plafond, aucun contact…) ne change rien à la liste d'un « Un autre ».
 */
export function montresApres(montres: readonly string[], autre: boolean, r: ResultatExemple): string[] {
  const base = autre ? [...montres] : [];
  if (r.etat === 'ecrit' || r.etat === 'sans_texte') return [...base, r.personne.enrollmentId].slice(-MONTRES_MAX);
  return base;
}

/**
 * « Voir un exemple » : l'accroche IA écrite pour un vrai contact avec le texte en cours, et le message complet.
 * Rien n'est enregistré ni envoyé ; « Un autre contact » tire une personne pas encore montrée dans ce tiroir.
 */
export function ExempleAccroche({ campagneId, canal, corps, sujet }: ExempleAccrocheProps) {
  const [pending, startTransition] = useTransition();
  const [exemple, setExemple] = useState<{ resultat: ResultatExemple; corps: string; sujet: string; canal: typeof canal } | null>(null);
  const [erreur, setErreur] = useState(false);
  const [montres, setMontres] = useState<string[]>([]);

  function ecrire(autre: boolean) {
    setErreur(false);
    startTransition(async () => {
      const res = await actionVoirExempleAccroche(campagneId, {
        canal,
        corps,
        sujet: canal === 'email' && sujet.trim() !== '' ? sujet : null,
        exclure: autre ? montres : [],
      });
      if (!res.ok) {
        setExemple(null);
        setErreur(true);
        return;
      }
      setMontres(montresApres(montres, autre, res.resultat));
      setExemple({ resultat: res.resultat, corps, sujet, canal });
    });
  }

  return (
    <VueExemple
      resultat={exemple?.resultat ?? null}
      erreur={erreur}
      pending={pending}
      perime={exemple !== null && (exemple.corps !== corps || exemple.sujet !== sujet || exemple.canal !== canal)}
      dejaMontres={montres.length}
      onVoir={() => ecrire(false)}
      onAutre={() => ecrire(true)}
    />
  );
}

export interface VueExempleProps {
  readonly resultat: ResultatExemple | null;
  /** L'action a refusé ou échoué (droits, entrée, erreur) : un seul message générique. */
  readonly erreur: boolean;
  readonly pending: boolean;
  /** Le texte a changé depuis l'exemple affiché. */
  readonly perime: boolean;
  readonly dejaMontres: number;
  readonly onVoir: () => void;
  readonly onAutre: () => void;
}

/** La partie sans état du bloc : ce qu'il affiche pour chaque réponse. */
export function VueExemple({ resultat: r, erreur, pending, perime, dejaMontres, onVoir, onAutre }: VueExempleProps) {
  const t = useTranslations('campagne.sequence.example');
  const tSeq = useTranslations('campagne.sequence');
  const tFiche = useTranslations('campagne.fiche');
  const tAngles = useTranslations('reglages.ton.angles');

  function qui(p: Personne): string {
    const nom = [p.prenom, p.initialeNom ? `${p.initialeNom}.` : null].filter(Boolean).join(' ') || t('someone');
    if (p.titre && p.entreprise) return t('whoTitleCompany', { nom, titre: p.titre, entreprise: p.entreprise });
    if (p.titre) return t('whoTitle', { nom, titre: p.titre });
    if (p.entreprise) return t('whoCompany', { nom, entreprise: p.entreprise });
    return nom;
  }

  const peutAutre = r !== null && (r.etat === 'ecrit' || r.etat === 'sans_texte' || (r.etat === 'aucun_contact' && dejaMontres > 0));

  return (
    <div className="jr-exemple-accroche" data-testid="exemple-accroche">
      <h4>
        {t('title')}
        <span>{t('caption')}</span>
      </h4>
      <div className="jr-carte-h-actions">
        <Bouton taille="petit" onClick={onVoir} disabled={pending}>
          {pending ? t('writing') : r ? t('again') : t('see')}
        </Bouton>
        {peutAutre && (
          <Bouton taille="petit" onClick={onAutre} disabled={pending}>
            {t('another')}
          </Bouton>
        )}
      </div>

      {(erreur || r?.etat === 'indisponible') && (
        <p className="jr-bandeau erreur" role="alert">
          {t('unavailable')}
        </p>
      )}

      {r?.etat === 'ecrit' && (
        <>
          <p className="jr-aide">
            {t('writtenFor', {
              qui: qui(r.personne),
              origine: r.personne.memeCampagne ? t('fromThisCampaign') : t('fromCampaign', { campagne: r.personne.campagneNom }),
            })}
          </p>
          <div className="jr-message sortant">
            {r.manquantes.length > 0 && (
              <div className="jr-bandeau attention">
                {tSeq('preview.missing', { n: r.manquantes.length, liste: r.manquantes.join(', ') })}
              </div>
            )}
            <div className="corps">
              {r.sujet && <b className="jr-message-objet">{r.sujet}</b>}
              <MessageSurligne message={r.message} accroche={r.accroche} />
            </div>
          </div>
          <p className="jr-aide">
            {t('angle', {
              angle: r.angle && ANGLES_ACCROCHE_CONNUS.has(r.angle) ? tAngles(r.angle) : tFiche('opener.angleInconnu'),
            })}
            {r.limite !== null && ` ${t('length', { longueur: r.longueur, limite: r.limite })}`}
          </p>
          {perime && <p className="jr-aide">{t('stale')}</p>}
        </>
      )}

      {r?.etat === 'sans_texte' && (
        <p className="jr-bandeau attention" role="status">
          {t('noOpener', { qui: qui(r.personne) })}{' '}
          {r.statut === 'refused'
            ? (r.motif ?? tFiche('opener.unknownReason'))
            : r.motif && MOTIFS_ACCROCHE_CONNUS.has(r.motif)
              ? tFiche(`opener.reasons.${r.motif}`)
              : tFiche('opener.unknownReason')}{' '}
          {t('tryAnother')}
        </p>
      )}
      {r?.etat === 'plafond_atteint' && (
        <p className="jr-bandeau attention" role="status">
          {t('capReached')}
        </p>
      )}
      {r?.etat === 'sans_cle' && (
        <p className="jr-bandeau attention" role="status">
          {t('noKey')}
        </p>
      )}
      {r?.etat === 'aucun_contact' && (
        <p className="jr-bandeau attention" role="status">
          {dejaMontres > 0 ? t('noMoreContact') : t('noContact')}
        </p>
      )}
    </div>
  );
}

/** Le message rendu, l'accroche mise en évidence là où elle s'insère (texte brut si on ne la retrouve pas). */
function MessageSurligne({ message, accroche }: { readonly message: string; readonly accroche: string }) {
  const debut = accroche === '' ? -1 : message.indexOf(accroche);
  if (debut < 0) return <>{message}</>;
  return (
    <>
      {message.slice(0, debut)}
      <mark className="jr-accroche-exemple">{accroche}</mark>
      {message.slice(debut + accroche.length)}
    </>
  );
}
