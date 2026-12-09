-- Sert la sélection du balayage de vérification des adresses (apps/worker/src/verification-emails.ts,
-- SQL_CONTACTS_A_VERIFIER), rejouée toutes les cinq minutes. Sans lui, chaque passage parcourt toute
-- la table contacts pour n'en garder que les adresses jamais vérifiées.
-- Index partiel : il ne porte que les contacts dont l'adresse reste à vérifier, donc il reste petit
-- quel que soit le volume de la table, et se vide à mesure que les verdicts sont écrits.
create index if not exists contacts_email_a_verifier_idx
  on public.contacts (created_at)
  where email_status = 'unknown' and email is not null;
