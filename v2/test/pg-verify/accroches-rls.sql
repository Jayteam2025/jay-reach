-- Accroche IA, tache 2 : RLS et contraintes de `accroches` et `ton_exemples`, jouees contre un vrai Postgres.
\set ON_ERROR_STOP on
\set A '11111111-1111-1111-1111-111111111111'
\set B '22222222-2222-2222-2222-222222222222'
\set UV 'aaaaaaaa-0000-0000-0000-000000000001'
\set UA 'aaaaaaaa-0000-0000-0000-000000000002'
\set UB 'bbbbbbbb-0000-0000-0000-000000000001'

reset role;
insert into organizations (id, name, slug) values (:'A', 'Org A', 'org-a'), (:'B', 'Org B', 'org-b');
insert into auth.users (id, email) values (:'UV', 'viewer@test.local'), (:'UA', 'admin@test.local'), (:'UB', 'b@test.local');
insert into memberships (organization_id, user_id, role) values (:'A', :'UV', 'viewer'), (:'A', :'UA', 'admin'), (:'B', :'UB', 'admin');
insert into lists (organization_id, name, context_note, origin) values (:'A', 'Liste A', 'Note', 'manual');
insert into campaigns (organization_id, name, list_id) select :'A', 'Campagne A', id from lists;
insert into contacts (organization_id, first_name) values (:'A', 'Test'), (:'A', 'Test deux');
insert into enrollments (organization_id, campaign_id, contact_id)
  select :'A', ca.id, co.id from campaigns ca, contacts co;

-- Ecrites par le service (bypass RLS).
set role service_role;
insert into accroches (organization_id, enrollment_id, contact_id, campaign_id)
  select organization_id, id, contact_id, campaign_id from enrollments order by id limit 1;
insert into ton_exemples (organization_id, body, origin) values (:'A', 'Exemple fictif A', 'operator');

-- 1 : un doublon d'inscription est rejete par la base.
do $$
begin
  begin
    insert into accroches (organization_id, enrollment_id, contact_id, campaign_id)
      select organization_id, enrollment_id, contact_id, campaign_id from accroches;
    raise exception 'FAIL 1 : enrollment_id en double accepte';
  exception when unique_violation then
    raise notice 'OK 1 : enrollment_id en double rejete';
  end;
end $$;

-- 2 : valeurs hors liste rejetees ; defauts corrects.
do $$
declare e uuid; r record;
begin
  select id into e from enrollments where id not in (select enrollment_id from accroches) limit 1;
  begin
    insert into accroches (organization_id, enrollment_id, contact_id, campaign_id, status)
      select organization_id, id, contact_id, campaign_id, 'inconnu' from enrollments where id = e;
    raise exception 'FAIL 2a : statut hors liste accepte';
  exception when check_violation then null; end;
  begin
    insert into accroches (organization_id, enrollment_id, contact_id, campaign_id, angle)
      select organization_id, id, contact_id, campaign_id, 'inconnu' from enrollments where id = e;
    raise exception 'FAIL 2b : angle hors liste accepte';
  exception when check_violation then null; end;
  begin
    insert into accroches (organization_id, enrollment_id, contact_id, campaign_id, famille)
      select organization_id, id, contact_id, campaign_id, 'inconnue' from enrollments where id = e;
    raise exception 'FAIL 2c : famille hors liste accepte';
  exception when check_violation then null; end;
  begin
    insert into ton_exemples (organization_id, body, origin) values ('11111111-1111-1111-1111-111111111111', 'x', 'inconnue');
    raise exception 'FAIL 2d : origine hors liste acceptee';
  exception when check_violation then null; end;
  begin
    insert into ton_exemples (organization_id, body, origin)
      select id, repeat('x', 1001), 'operator' from organizations limit 1;
    raise exception 'FAIL 2e : corps de plus de 1000 caracteres accepte';
  exception when check_violation then null; end;
  select status, attempts, explored into r from accroches limit 1;
  if r.status <> 'pending' or r.attempts <> 0 or r.explored then raise exception 'FAIL 2f : defauts faux %', r; end if;
  raise notice 'OK 2 : contraintes et defauts';
end $$;

-- 3 : la suppression d'une inscription emporte son accroche ; celle d'une accroche emporte l'exemple appris (cascade).
do $$
declare ac uuid; ex uuid; o uuid;
begin
  select id, organization_id into ac, o from accroches limit 1;
  insert into ton_exemples (organization_id, body, origin, accroche_id) values (o, 'Appris fictif', 'learned', ac) returning id into ex;
  begin
    insert into ton_exemples (organization_id, body, origin, accroche_id) values (o, 'Doublon', 'learned', ac);
    raise exception 'FAIL 3a : deux exemples pour une accroche';
  exception when unique_violation then null; end;
  delete from accroches where id = ac;
  if exists (select 1 from ton_exemples where id = ex) then raise exception 'FAIL 3b : l exemple appris survit a son accroche'; end if;
  raise notice 'OK 3 : cascade accroche -> exemple appris';
end $$;
-- on remet une accroche pour la suite
insert into accroches (organization_id, enrollment_id, contact_id, campaign_id)
  select organization_id, id, contact_id, campaign_id from enrollments order by id limit 1;

-- 3c : un exemple ne peut citer qu'une accroche de SA organisation (cle etrangere composite).
do $$
declare ac uuid;
begin
  select id into ac from accroches limit 1;
  begin
    insert into ton_exemples (organization_id, body, origin, accroche_id) values ('22222222-2222-2222-2222-222222222222', 'Croise', 'learned', ac);
    raise exception 'FAIL 3c : un exemple cite l accroche d une autre organisation';
  exception when foreign_key_violation then null; end;
  raise notice 'OK 3c : accroche_id croise entre organisations rejete';
end $$;

-- 4 : lecture par role et par organisation.
reset role;
set role authenticated;
select set_config('test.user_id', :'UV', false);
do $$
begin
  if (select count(*) from accroches) <> 1 then raise exception 'FAIL 4a : le viewer ne lit pas l accroche de son organisation'; end if;
  if (select count(*) from ton_exemples) <> 1 then raise exception 'FAIL 4b : le viewer ne lit pas les exemples'; end if;
  raise notice 'OK 4 : un viewer lit son organisation';
end $$;
select set_config('test.user_id', :'UB', false);
do $$
begin
  if (select count(*) from accroches) <> 0 or (select count(*) from ton_exemples) <> 0 then
    raise exception 'FAIL 4c : un membre d une autre organisation lit des lignes';
  end if;
  raise notice 'OK 4c : aucune fuite vers une autre organisation';
end $$;

-- 5 : ecriture. Viewer ET admin : refusee sur ton_exemples comme sur accroches (aucune politique d'ecriture ;
-- grants.sql a rouvert les droits de table, donc c'est la RLS seule qui est prouvee ici).
select set_config('test.user_id', :'UV', false);
do $$
declare n int;
begin
  begin
    insert into ton_exemples (organization_id, body, origin) values ('11111111-1111-1111-1111-111111111111', 'x', 'operator');
    raise exception 'FAIL 5a : un viewer ecrit ton_exemples';
  exception when insufficient_privilege then null; end;
  update ton_exemples set body = 'pirate'; get diagnostics n = row_count;
  if n <> 0 then raise exception 'FAIL 5b : un viewer modifie ton_exemples'; end if;
  delete from ton_exemples; get diagnostics n = row_count;
  if n <> 0 then raise exception 'FAIL 5c : un viewer supprime ton_exemples'; end if;
  raise notice 'OK 5 : un viewer n ecrit pas ton_exemples';
end $$;
select set_config('test.user_id', :'UA', false);
do $$
declare n int;
begin
  begin
    insert into ton_exemples (organization_id, body, origin) values ('11111111-1111-1111-1111-111111111111', 'Exemple admin', 'operator');
    raise exception 'FAIL 5d : un admin ecrit ton_exemples';
  exception when insufficient_privilege then null; end;
  update ton_exemples set active = false; get diagnostics n = row_count;
  if n <> 0 then raise exception 'FAIL 5d2 : un admin modifie ton_exemples'; end if;
  delete from ton_exemples; get diagnostics n = row_count;
  if n <> 0 then raise exception 'FAIL 5d3 : un admin supprime ton_exemples'; end if;
  begin
    insert into ton_exemples (organization_id, body, origin) values ('22222222-2222-2222-2222-222222222222', 'x', 'operator');
    raise exception 'FAIL 5e : un admin ecrit chez une autre organisation';
  exception when insufficient_privilege then null; end;
  begin
    update accroches set text = 'pirate'; get diagnostics n = row_count;
    if n <> 0 then raise exception 'FAIL 5f : un admin modifie accroches'; end if;
    insert into accroches (organization_id, enrollment_id, contact_id, campaign_id)
      select organization_id, id, contact_id, campaign_id from enrollments where id not in (select enrollment_id from accroches) limit 1;
    raise exception 'FAIL 5g : un admin ecrit accroches';
  exception when insufficient_privilege then null; end;
  delete from accroches; get diagnostics n = row_count;
  if n <> 0 then raise exception 'FAIL 5h : un admin supprime accroches'; end if;
  raise notice 'OK 5bis : un admin n ecrit ni ton_exemples ni accroches';
end $$;
reset role;
