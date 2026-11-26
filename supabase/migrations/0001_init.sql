-- =============================================================================
-- Concours de déguisement Dougs 2026 : schéma, RLS et RPC
-- Idempotent : peut être rejoué sans risque (CI/CD applique tous les fichiers
-- de supabase/migrations à chaque déploiement).
-- =============================================================================

create schema if not exists extensions;
create extension if not exists unaccent with schema extensions;

-- Schéma interne : jamais exposé par PostgREST (seuls public/graphql_public le sont).
create schema if not exists private;
revoke all on schema private from public;

-- -----------------------------------------------------------------------------
-- Tables
-- -----------------------------------------------------------------------------
create table if not exists public.employees (
  id          int  primary key,
  first_name  text not null,
  last_name   text not null,
  department  text,
  avatar      text,            -- data URL JPEG 96 px
  start_date  date not null    -- ne sort JAMAIS vers le client
);

create table if not exists public.votes (
  voter_id      int primary key references public.employees(id),
  candidate_id  int not null references public.employees(id),
  email         text not null,
  device_token  text,
  ip            inet,
  created_at    timestamptz not null default now(),
  constraint votes_not_self check (voter_id <> candidate_id)
);
create index if not exists votes_candidate_idx on public.votes (candidate_id);

create table if not exists public.vote_attempts (
  id          bigserial primary key,
  voter_id    int,
  ip          inet,
  created_at  timestamptz not null default now()
);
create index if not exists vote_attempts_voter_idx on public.vote_attempts (voter_id, created_at);
create index if not exists vote_attempts_ip_idx    on public.vote_attempts (ip, created_at);

-- RLS partout, aucune policy : anon/authenticated ne voient rien.
alter table public.employees     enable row level security;
alter table public.votes         enable row level security;
alter table public.vote_attempts enable row level security;

-- Ceinture + bretelles : on retire aussi les GRANT par défaut de Supabase.
revoke all on table public.employees, public.votes, public.vote_attempts from public, anon, authenticated;
revoke all on sequence public.vote_attempts_id_seq from public, anon, authenticated;

-- -----------------------------------------------------------------------------
-- Réglages et helpers internes
-- -----------------------------------------------------------------------------

-- Clôture : 27/11/2026 00:00 heure de Paris (CET = UTC+1).
create or replace function private.vote_deadline() returns timestamptz
language sql immutable set search_path = '' as
$$ select timestamptz '2026-11-27 00:00:00+01' $$;

-- Horloge serveur. Fonction à part pour que les tests puissent la surcharger
-- dans une transaction annulée ensuite (clôture simulée).
create or replace function private.now_() returns timestamptz
language sql stable set search_path = '' as
$$ select now() $$;

-- Rate-limit : nombre d'échecs tolérés sur la fenêtre glissante.
create or replace function private.max_failures_per_voter() returns int
language sql immutable set search_path = '' as $$ select 5 $$;
create or replace function private.max_failures_per_ip() returns int
language sql immutable set search_path = '' as $$ select 5 $$;
create or replace function private.failure_window() returns interval
language sql immutable set search_path = '' as $$ select interval '15 minutes' $$;

-- Normalisation pour la recherche : minuscules, sans accents.
create or replace function private.norm(t text) returns text
language sql stable set search_path = '' as
$$ select lower(extensions.unaccent('extensions.unaccent'::regdictionary, coalesce(t, ''))) $$;

-- Email : minuscules, sans espaces, sans +tag. NULL si pas @dougs.fr.
create or replace function private.normalize_email(p_email text) returns text
language plpgsql immutable set search_path = '' as
$$
declare
  e text := lower(btrim(coalesce(p_email, '')));
  local_part text;
begin
  if e !~ '^[a-z0-9._%+-]+@dougs\.fr$' then
    return null;
  end if;
  local_part := regexp_replace(split_part(e, '@', 1), '\+.*$', '');
  if local_part = '' then
    return null;
  end if;
  return local_part || '@dougs.fr';
end
$$;

-- IP du client, lue dans les en-têtes transmis par PostgREST.
create or replace function private.client_ip() returns inet
language plpgsql stable set search_path = '' as
$$
declare
  h json;
  raw text;
begin
  begin
    h := nullif(current_setting('request.headers', true), '')::json;
  exception when others then
    return null;
  end;
  if h is null then
    return null;
  end if;
  raw := coalesce(h ->> 'cf-connecting-ip',
                  btrim(split_part(h ->> 'x-forwarded-for', ',', 1)),
                  h ->> 'x-real-ip');
  begin
    return nullif(raw, '')::inet;
  exception when others then
    return null;
  end;
end
$$;

create or replace function private.is_rate_limited(p_voter_id int, p_ip inet) returns boolean
language sql stable set search_path = '' as
$$
  select
    (select count(*) from public.vote_attempts a
      where a.voter_id = p_voter_id
        and a.created_at > private.now_() - private.failure_window()) >= private.max_failures_per_voter()
    or
    (p_ip is not null and
     (select count(*) from public.vote_attempts a
       where a.ip = p_ip
         and a.created_at > private.now_() - private.failure_window()) >= private.max_failures_per_ip())
$$;

-- Vérifie l'identité. Renvoie NULL si OK, sinon un code d'erreur générique :
--   'invalid'       email, personne ou date incorrects (indistinguables)
--   'rate_limited'  trop d'échecs récents (voter_id ou IP)
-- Les échecs sont journalisés dans vote_attempts. Les fonctions appelantes
-- RENVOIENT l'erreur (pas de RAISE) pour que l'INSERT de journalisation ne soit
-- pas annulé par un rollback.
create or replace function private.check_identity(p_voter_id int, p_start_date date, p_email text, p_ip inet)
returns text
language plpgsql volatile set search_path = '' as
$$
declare
  real_start date;
begin
  if private.normalize_email(p_email) is null then
    return 'invalid';
  end if;

  -- Le rate-limit est évalué AVANT de comparer la date : sinon « bonne date
  -- mais bloqué » et « mauvaise date » donneraient deux réponses différentes,
  -- et le blocage servirait d'oracle pour deviner la date.
  if private.is_rate_limited(p_voter_id, p_ip) then
    return 'rate_limited';
  end if;

  select e.start_date into real_start from public.employees e where e.id = p_voter_id;
  if real_start is null or p_start_date is null or real_start <> p_start_date then
    insert into public.vote_attempts (voter_id, ip, created_at) values (p_voter_id, p_ip, private.now_());
    return 'invalid';
  end if;

  return null;
end
$$;

create or replace function private.employee_json(e public.employees, with_avatar boolean)
returns jsonb
language sql stable set search_path = '' as
$$
  select jsonb_build_object(
    'id', e.id,
    'first_name', e.first_name,
    'last_name', e.last_name,
    'department', e.department
  ) || case when with_avatar then jsonb_build_object('avatar', e.avatar) else '{}'::jsonb end
$$;

-- -----------------------------------------------------------------------------
-- RPC publiques (security definer, search_path vide, tout est qualifié)
-- -----------------------------------------------------------------------------

-- Statut public : heure serveur, clôture, compteur de votes (pas de nominatif).
create or replace function public.get_status()
returns jsonb
language sql stable security definer set search_path = '' as
$$
  select jsonb_build_object(
    'server_now', private.now_(),
    'deadline',   private.vote_deadline(),
    'closed',     private.now_() >= private.vote_deadline(),
    'votes',      (select count(*) from public.votes)
  )
$$;

-- Recherche de collaborateurs : insensible aux accents et à la casse, chaque mot
-- tapé doit apparaître dans « prénom nom ». Jamais de start_date.
create or replace function public.search_employees(q text)
returns table (id int, first_name text, last_name text, department text, avatar text)
language sql stable security definer set search_path = '' as
$$
  with needle as (
    select array_remove(regexp_split_to_array(btrim(private.norm(left(coalesce(q, ''), 80))), '\s+'), '') as words
  )
  select e.id, e.first_name, e.last_name, e.department, e.avatar
  from public.employees e, needle n
  where cardinality(n.words) > 0
    and not exists (
      select 1 from unnest(n.words) w
      where strpos(private.norm(e.first_name || ' ' || e.last_name), w) = 0
    )
  order by
    (private.norm(e.first_name) like n.words[1] || '%'
       or private.norm(e.last_name) like n.words[1] || '%') desc,
    e.last_name, e.first_name
  limit 20
$$;

-- Étape « Qui es-tu ? » : vérifie l'identité, dit si la personne a déjà voté.
create or replace function public.identify(p_voter_id int, p_start_date date, p_email text)
returns jsonb
language plpgsql volatile security definer set search_path = '' as
$$
declare
  ip inet := private.client_ip();
  err text;
  me public.employees;
begin
  err := private.check_identity(p_voter_id, p_start_date, p_email, ip);
  if err is not null then
    return jsonb_build_object('ok', false, 'error', err);
  end if;
  select * into me from public.employees e where e.id = p_voter_id;
  return jsonb_build_object(
    'ok', true,
    'voter', private.employee_json(me, true),
    'has_voted', exists (select 1 from public.votes v where v.voter_id = p_voter_id),
    'closed', private.now_() >= private.vote_deadline()
  );
end
$$;

-- Le vote. Contrôles dans l'ordre : clôture, email, rate-limit + date,
-- candidat ≠ votant, candidat existant, pas déjà voté.
create or replace function public.cast_vote(
  p_voter_id int, p_start_date date, p_email text, p_candidate_id int, p_device_token text
)
returns jsonb
language plpgsql volatile security definer set search_path = '' as
$$
declare
  ip inet := private.client_ip();
  err text;
begin
  -- (1) clôture, heure du serveur uniquement
  if private.now_() >= private.vote_deadline() then
    return jsonb_build_object('ok', false, 'error', 'closed');
  end if;

  -- (2) email @dougs.fr, (3) date d'arrivée, (4) rate-limit
  err := private.check_identity(p_voter_id, p_start_date, p_email, ip);
  if err is not null then
    return jsonb_build_object('ok', false, 'error', err);
  end if;

  -- (5) pas de vote pour soi-même
  if p_candidate_id is null or p_candidate_id = p_voter_id then
    return jsonb_build_object('ok', false, 'error', 'self_vote');
  end if;
  if not exists (select 1 from public.employees e where e.id = p_candidate_id) then
    return jsonb_build_object('ok', false, 'error', 'invalid_candidate');
  end if;

  -- (6) un seul vote par personne (la PK sur voter_id fait foi)
  insert into public.votes (voter_id, candidate_id, email, device_token, ip, created_at)
  values (p_voter_id, p_candidate_id, private.normalize_email(p_email),
          left(p_device_token, 64), ip, private.now_())
  on conflict (voter_id) do nothing;
  if not found then
    return jsonb_build_object('ok', false, 'error', 'already_voted');
  end if;

  return jsonb_build_object('ok', true);
end
$$;

-- Classement, uniquement pour qui a déjà voté.
create or replace function public.get_results(p_voter_id int, p_start_date date)
returns jsonb
language plpgsql volatile security definer set search_path = '' as
$$
declare
  ip inet := private.client_ip();
  real_start date;
  ranking jsonb;
begin
  if private.is_rate_limited(p_voter_id, ip) then
    return jsonb_build_object('ok', false, 'error', 'rate_limited');
  end if;
  select e.start_date into real_start from public.employees e where e.id = p_voter_id;
  if real_start is null or p_start_date is null or real_start <> p_start_date then
    insert into public.vote_attempts (voter_id, ip, created_at) values (p_voter_id, ip, private.now_());
    return jsonb_build_object('ok', false, 'error', 'invalid');
  end if;
  if not exists (select 1 from public.votes v where v.voter_id = p_voter_id) then
    return jsonb_build_object('ok', false, 'error', 'not_voted');
  end if;

  with counts as (
    select v.candidate_id, count(*)::int as n from public.votes v group by v.candidate_id
  ), ranked as (
    select e, c.n,
           rank() over (order by c.n desc) as rnk,
           row_number() over (order by c.n desc, e.last_name, e.first_name) as pos
    from counts c join public.employees e on e.id = c.candidate_id
  )
  select coalesce(jsonb_agg(
           private.employee_json(r.e, r.pos <= 3)
             || jsonb_build_object('votes', r.n, 'rank', r.rnk)
           order by r.pos), '[]'::jsonb)
    into ranking
  from ranked r;

  return jsonb_build_object(
    'ok', true,
    'closed', private.now_() >= private.vote_deadline(),
    'server_now', private.now_(),
    'total_votes', (select count(*) from public.votes),
    'my_candidate_id', (select v.candidate_id from public.votes v where v.voter_id = p_voter_id),
    'podium', coalesce((select jsonb_agg(x) from jsonb_array_elements(ranking) with ordinality t(x, i) where i <= 3), '[]'::jsonb),
    'others', coalesce((select jsonb_agg(x) from jsonb_array_elements(ranking) with ordinality t(x, i) where i > 3), '[]'::jsonb)
  );
end
$$;

-- -----------------------------------------------------------------------------
-- Droits d'exécution : uniquement les RPC publiques, rien dans private.
-- -----------------------------------------------------------------------------
revoke all on all functions in schema private from public, anon, authenticated;
revoke all on function public.get_status()                                  from public;
revoke all on function public.search_employees(text)                        from public;
revoke all on function public.identify(int, date, text)                     from public;
revoke all on function public.cast_vote(int, date, text, int, text)         from public;
revoke all on function public.get_results(int, date)                        from public;
grant execute on function public.get_status()                               to anon, authenticated;
grant execute on function public.search_employees(text)                     to anon, authenticated;
grant execute on function public.identify(int, date, text)                  to anon, authenticated;
grant execute on function public.cast_vote(int, date, text, int, text)      to anon, authenticated;
grant execute on function public.get_results(int, date)                     to anon, authenticated;

-- Demande à PostgREST de recharger son cache de schéma.
notify pgrst, 'reload schema';
