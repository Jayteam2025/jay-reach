# Jay Reach : principes d'interface

Référence complète : [système de design](../v2/docs/08-design-system.md). Quand ce document et le code divergent,
le code fait foi : `v2/apps/web/app/styles/jetons.css` et `composants.css`.

## Couleurs

- Un seul thème clair, pas de mode sombre.
- Toutes les couleurs sont des jetons `--jr-*`. Aucune valeur hexadécimale dans un composant.
- Accent vert `--jr-accent` (`#146C5A`) : réservé à ce qui est actif ou actionnable. Une seule action principale
  pleine par vue.
- `--jr-bon`, `--jr-attention`, `--jr-erreur` : états. L'erreur est réservée à ce qui demande une action tout de suite.
- Texte sur fond clair en attention : `--jr-attention-texte` (contraste AA).
- Aucun jeton, couleur ou police de Jay : Jay Reach est un produit distinct.

## Typographie

- Instrument Sans pour l'interface, Geist Mono pour ce qui est mesuré (compteurs, scores, codes de canal).
- Tailles : 24 px (titre), 14 px (corps), 12,5 px (petit). Casse de phrase.

## Formes et composants

- Rayons : 6 px (contrôles), 10 px (cartes). Grille de 4 px.
- Ombres seulement pour les tiroirs et les menus.
- Les composants de base sont dans `v2/apps/web/components/ui/` (Bouton, Carte, Champ, Table, Tiroir, Puce,
  EtatVide...). Les réutiliser avant d'en créer un.
- Grilles en `minmax(0,1fr)`, cartes en `min-width:0`, texte qui passe à la ligne.
- Des tests gardent certaines règles (`app/styles/*.test.ts`) : action principale, taille des cibles, mise en page.

## Ton et langue

- L'interface vouvoie, en phrases courtes et factuelles.
- Trois langues dès le premier écran (fr, en, nl) dans `v2/packages/i18n/src/messages/`. Aucune chaîne en dur.
- Les mots disent ce que les chiffres comptent (« remis » n'est pas « parti ») ; un test verrouille ce vocabulaire.
- Les canaux s'écrivent en toutes lettres courtes : `EMAIL`, `LINKEDIN`, `COURRIER`.

## Accessibilité

- Focus visible (contour accent), animations coupées avec `prefers-reduced-motion`.
- Les boutons sans texte portent un `aria-label`.
- Cibles cliquables assez grandes.

## À confirmer par JB

- Le document 08 parle de lime et de `--slate2`, le code utilise le vert `#146C5A` : mettre le document 08 à jour ?
- Le mobile est-il un objectif pour l'application ?
