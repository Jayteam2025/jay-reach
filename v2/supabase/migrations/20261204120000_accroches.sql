-- Accroche IA, tache 2 : la table des accroches ecrites par le modele et celle des exemples de ton.
--
-- `accroches` est ecrite par le service seulement (le worker contourne la RLS) : aucune politique
-- d'ecriture pour `authenticated`. `ton_exemples` n'est lue que
-- par `authenticated` : l'ecran l'ecrit cote serveur (pool de service).
-- Aucune fonction creee ici, donc aucun EXECUTE a revoquer.
-- `actions.block_reason` est un `text` sans contrainte : `accroche_en_attente` n'a rien a etendre.
-- Les regles de style n'ont pas de table : cle `ton_regles` dans `organization_settings`.

create table public.accroches (
  id uuid primary key default gen_random_uuid(),
  organization_id uuid not null references public.organizations(id) on delete cascade,
  -- Cible de la clé étrangère composite de `ton_exemples` : une accroche ne peut pas être citée par une autre organisation.
  constraint accroches_id_org_uniq unique (id, organization_id),
  enrollment_id uuid not null unique references public.enrollments(id) on delete cascade,
  contact_id uuid not null references public.contacts(id) on delete cascade,
  campaign_id uuid not null references public.campaigns(id) on delete cascade,
  status text not null default 'pending'
    check (status in ('pending', 'written', 'refused', 'guard_failed', 'failed')),
  angle text check (angle in ('post_reagi', 'titre', 'nomination', 'offre_emploi', 'entreprise', 'autre')),
  famille text check (famille in ('engageur', 'autre')),
  text text,
  sources jsonb,
  explored boolean not null default false,
  model text,
  attempts integer not null default 0,
  -- Motif court : code de refus, de garde ou d'erreur.
  error text,
  next_attempt_at timestamptz,
  -- Début de la période où la ligne est écrivable (inscription et campagne actives, pas de suppression, post relu).
  -- La garde de 36 h compte depuis cet instant, pas depuis la création : une pause ne condamne personne.
  ecrivable_depuis timestamptz,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  written_at timestamptz
);

create index accroches_org_status_idx on public.accroches (organization_id, status);
-- Balayage du worker (à enfiler, horloge, délai) : toutes organisations, `pending` seulement, triées par création.
-- Une ligne par inscription à jamais : sans index partiel, ces requêtes balaieraient toute la table.
create index accroches_pending_idx on public.accroches (created_at) where status = 'pending';
-- Fiche contact (accroche la plus récente d'un contact) et cascade de suppression d'un contact.
create index accroches_contact_idx on public.accroches (contact_id, created_at desc);
-- Passage à blanc sur une campagne, et cascade de suppression d'une campagne.
create index accroches_campaign_idx on public.accroches (campaign_id);

create table public.ton_exemples (
  id uuid primary key default gen_random_uuid(),
  organization_id uuid not null references public.organizations(id) on delete cascade,
  body text not null check (char_length(body) <= 1000),
  origin text not null check (origin in ('operator', 'learned')),
  -- Un exemple appris porte le prénom et l'entreprise d'une vraie personne : il disparaît avec son accroche (cascade),
  -- jamais détaché et conservé. Clé composite : l'accroche doit être de la MÊME organisation que l'exemple.
  accroche_id uuid unique,
  constraint ton_exemples_accroche_fk foreign key (accroche_id, organization_id)
    references public.accroches (id, organization_id) on delete cascade,
  active boolean not null default true,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create index ton_exemples_org_idx on public.ton_exemples (organization_id, active);

alter table public.accroches enable row level security;
alter table public.accroches force row level security;
alter table public.ton_exemples enable row level security;
alter table public.ton_exemples force row level security;

create policy accroches_read on public.accroches for select to authenticated
  using (organization_id in (select app.user_orgs('viewer')));

create policy ton_exemples_read on public.ton_exemples for select to authenticated
  using (organization_id in (select app.user_orgs('viewer')));

-- Supabase accorde par defaut tous les privileges a `anon` et `authenticated` sur toute table creee dans `public`
-- (motif suivi depuis la migration 20260909120000, voir engine_status). Aucun code n'utilise ces tables par un autre
-- chemin que le pool serveur (web, worker) : `anon` n'en a aucun besoin ; `authenticated` ne fait que lire (aucune
-- politique d'ecriture sur `ton_exemples`, ecrite cote serveur). TRUNCATE echappe a la RLS : jamais pour `authenticated`.
revoke all on public.accroches from anon;
revoke all on public.ton_exemples from anon;
revoke insert, update, delete, truncate, references, trigger on public.accroches from authenticated;
revoke insert, update, delete, truncate, references, trigger on public.ton_exemples from authenticated;
-- Ce que la RLS ci-dessus suppose : explicite, pour que le contrôle final ne dépende pas des droits par défaut.
grant select on public.accroches to authenticated;
grant select on public.ton_exemples to authenticated;

-- La migration se verifie elle-meme.
do $$
begin
  if to_regclass('public.accroches') is null then raise exception 'accroches absente'; end if;
  if to_regclass('public.ton_exemples') is null then raise exception 'ton_exemples absente'; end if;
  if not (select relrowsecurity and relforcerowsecurity from pg_class where oid = 'public.accroches'::regclass) then
    raise exception 'RLS non activee sur accroches';
  end if;
  if not (select relrowsecurity and relforcerowsecurity from pg_class where oid = 'public.ton_exemples'::regclass) then
    raise exception 'RLS non activee sur ton_exemples';
  end if;
  if exists (select 1 from pg_policies where schemaname = 'public' and tablename = 'accroches' and cmd <> 'SELECT') then
    raise exception 'accroches doit rester sans politique d''ecriture';
  end if;
  if not exists (select 1 from pg_constraint where conrelid = 'public.accroches'::regclass and contype = 'u') then
    raise exception 'unicite de enrollment_id manquante';
  end if;
  if has_table_privilege('anon', 'public.accroches', 'select')
     or has_table_privilege('anon', 'public.ton_exemples', 'select') then
    raise exception 'anon garde un droit sur accroches ou ton_exemples';
  end if;
  if has_table_privilege('authenticated', 'public.accroches', 'insert')
     or has_table_privilege('authenticated', 'public.accroches', 'update')
     or has_table_privilege('authenticated', 'public.accroches', 'delete')
     or has_table_privilege('authenticated', 'public.accroches', 'truncate')
     or has_table_privilege('authenticated', 'public.ton_exemples', 'insert')
     or has_table_privilege('authenticated', 'public.ton_exemples', 'update')
     or has_table_privilege('authenticated', 'public.ton_exemples', 'delete')
     or has_table_privilege('authenticated', 'public.ton_exemples', 'truncate') then
    raise exception 'authenticated garde un droit d''ecriture ou de troncature non prevu';
  end if;
  if not has_table_privilege('authenticated', 'public.accroches', 'select')
     or not has_table_privilege('authenticated', 'public.ton_exemples', 'select') then
    raise exception 'authenticated ne peut plus lire accroches ou ton_exemples';
  end if;
  if not exists (select 1 from pg_constraint where conname = 'ton_exemples_accroche_fk' and confdeltype = 'c') then
    raise exception 'ton_exemples.accroche_id doit etre en cascade, par cle composite';
  end if;
end $$;
