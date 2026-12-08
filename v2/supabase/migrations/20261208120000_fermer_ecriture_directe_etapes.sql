-- #219 : les étapes d'une séquence ne s'écrivent plus que par les fonctions du
-- cœur (verrou de séquence, transaction). Une écriture directe par un client
-- authentifié déplacerait les inscriptions en cours sans passer par ce verrou.
-- Lecture (SELECT, RLS) conservée ; la politique sequence_steps_write reste,
-- inerte faute de droit. `app.move_sequence_step` n'est pas touché (non exposé).
revoke insert, update, delete, truncate on public.sequence_steps from public, anon, authenticated;

-- La migration vérifie elle-même son effet : elle échoue si une écriture reste ouverte.
do $$
declare
  r text;
begin
  select string_agg(x, ', ') into r from (
    select 'sequence_steps:' || ro || ':' || p as x
      from unnest(array['anon', 'authenticated']) ro,
           unnest(array['INSERT', 'UPDATE', 'DELETE', 'TRUNCATE']) p
     where has_table_privilege(ro, 'public.sequence_steps', p)
    union all
    -- CASE : SQL ne garantit pas l'évaluation court-circuitée d'un AND.
    select 'move_sequence_step:' || ro
      from unnest(array['anon', 'authenticated']) ro
     where case
             when to_regprocedure('public.move_sequence_step(uuid,boolean)') is null then false
             else has_function_privilege(ro, 'public.move_sequence_step(uuid,boolean)', 'EXECUTE')
           end
  ) t;
  if r is not null then
    raise exception 'Écriture directe des étapes encore ouverte : %', r;
  end if;
end $$;
