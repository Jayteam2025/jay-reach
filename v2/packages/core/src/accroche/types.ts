export type Angle = 'post_reagi' | 'titre' | 'nomination' | 'offre_emploi' | 'entreprise' | 'autre';
export type Famille = 'engageur' | 'autre';

export interface EntreesAccroche {
  prenom?: string;
  titre?: string;
  entreprise?: string;
  tailleEntreprise?: string;
  categorieEntreprise?: string;
  signal?: { kind: 'job_posting' | 'appointment' | 'tradeshow'; titre?: string; date?: string };
  post?: { auteur?: string; sujet?: string; relu: boolean };
}

export type SortieAccroche =
  | { angle: Angle; phrase: string; faits: { champ: string; valeur: string }[] }
  | { refus: string };
