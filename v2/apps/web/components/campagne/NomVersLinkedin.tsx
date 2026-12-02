import { IconeLinkedin } from '../ui/IconeLinkedin';

/**
 * Le nom d'une personne dans un tableau de campagne : avec une URL LinkedIn il ouvre le profil dans
 * un nouvel onglet (même modèle que `ColonneContact`), sans URL il reste un simple texte en gras.
 * Jamais de lien vide : une valeur `null` ne produit aucun `href`.
 */
export function NomVersLinkedin({
  nom,
  linkedinUrl,
  libelleLien,
}: {
  nom: string;
  linkedinUrl: string | null;
  libelleLien: string;
}) {
  if (!linkedinUrl) return <b>{nom}</b>;
  return (
    <a className="lien-li" href={linkedinUrl} target="_blank" rel="noopener noreferrer" aria-label={libelleLien}>
      <b>{nom}</b>
      <IconeLinkedin className="jr-ico-li" />
    </a>
  );
}
