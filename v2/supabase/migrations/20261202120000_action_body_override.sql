-- Retouche du texte d'un envoi en attente (une ligne de `actions`), avant son depart.
-- Conception et concurrence : docs/superpowers/specs/2026-12-02-retouche-envoi-concurrence.md (section Stockage).
-- Colonnes seulement ; l'ecriture cote app et le gel cote worker viennent dans des taches suivantes.
-- Pas de declencheur (retire apres relecture adverse) : la contrainte ci-dessous est la seule garantie du worker.
-- Idempotente : rejouable sans erreur.
alter table public.actions
  add column if not exists body_override text,
  add column if not exists body_override_by uuid references auth.users (id),
  add column if not exists body_override_at timestamptz,
  add column if not exists body_override_version int not null default 0,
  add column if not exists body_frozen_at timestamptz;

alter table public.actions drop constraint if exists actions_body_override_check;
alter table public.actions add constraint actions_body_override_check
  check (body_override is null or (
    channel in ('email', 'linkedin_message')
    and position('{{' in body_override) = 0
    and btrim(body_override, E' \t\r\n') <> ''
    and char_length(body_override) <= case channel when 'linkedin_message' then 8000 else 20000 end
  ));

-- Jointure et suppression en cascade sur auth.users : sans index, chaque suppression d'utilisateur parcourt actions.
create index if not exists actions_body_override_by_idx on public.actions (body_override_by);
