-- Tests des RPC. Tout se passe dans une transaction annulée à la fin :
-- aucune donnée de test ne reste, on peut le jouer sur n'importe quelle base
-- où la migration est appliquée. Le moindre échec lève une exception
-- (psql -v ON_ERROR_STOP=1 => code de sortie ≠ 0).
\set ON_ERROR_STOP 1
\set QUIET 1
\o /dev/null
begin;

create function pg_temp.check(cond boolean, label text) returns void language plpgsql as $$
begin
  if cond is not true then
    raise exception 'ÉCHEC : %', label;
  end if;
  raise notice 'ok - %', label;
end $$;

create function pg_temp.as_ip(ip text) returns void language sql as $$
  select set_config('request.headers', json_build_object('x-forwarded-for', ip || ', 10.255.0.1')::text, true);
$$;

-- Jeu de données isolé (ids négatifs, jamais utilisés par Lucca)
insert into public.employees (id, first_name, last_name, department, avatar, start_date) values
  (-1, 'Zoé',     'Testé',    'QA',   'data:image/jpeg;base64,AAA', '2020-01-15'),
  (-2, 'Hélène',  'Ëssai',    'QA',   null,                         '2021-06-01'),
  (-3, 'Bruce',   'Wayne',    'Tech', null,                         '2019-03-03'),
  (-4, 'Diana',   'Prince',   'Tech', null,                         '2018-04-04'),
  (-5, 'Clark',   'Kent',     'Tech', null,                         '2017-05-05'),
  (-6, 'Peter',   'Parker',   'Tech', null,                         '2016-06-06');

-- ---------------------------------------------------------------- recherche
select pg_temp.as_ip('10.0.0.1');
select pg_temp.check((select count(*) from public.search_employees('helene essai')) = 1,
  'recherche insensible aux accents et à la casse');
select pg_temp.check((select count(*) from public.search_employees('ESSAI hél')) = 1,
  'recherche multi-mots dans le désordre');
select pg_temp.check((select count(*) from public.search_employees('   ')) = 0,
  'recherche vide => aucun résultat');
select pg_temp.check((select count(*) from public.search_employees('e')) <= 20,
  'recherche limitée à 20 résultats');
select pg_temp.check(
  not exists (select 1 from information_schema.routines r
              join information_schema.parameters p on p.specific_name = r.specific_name
              where r.routine_schema = 'public' and r.routine_name = 'search_employees'
                and p.parameter_name = 'start_date'),
  'search_employees ne renvoie jamais start_date');

-- ---------------------------------------------------------------- identification
select pg_temp.check((public.identify(-1, '2020-01-15', 'zoe.teste@dougs.fr') ->> 'ok')::boolean,
  'identification correcte acceptée');
select pg_temp.check((public.identify(-1, '2020-01-15', 'zoe@gmail.com') ->> 'error') = 'invalid',
  'email hors @dougs.fr refusé');
select pg_temp.check(private.normalize_email('  Zoe.Teste+costume@DOUGS.fr ') = 'zoe.teste@dougs.fr',
  'email normalisé (minuscules, sans +tag, sans espaces)');
select pg_temp.check((public.identify(-1, '2020-01-16', 'zoe.teste@dougs.fr') ->> 'error') = 'invalid',
  'mauvaise date => erreur générique « invalid »');
select pg_temp.check((public.identify(-999999, '2020-01-15', 'x@dougs.fr') ->> 'error') = 'invalid',
  'personne inconnue => même erreur générique');

-- ---------------------------------------------------------------- résultats avant vote
select pg_temp.as_ip('10.0.0.2');
select pg_temp.check((public.get_results(-2, '2021-06-01') ->> 'error') = 'not_voted',
  'résultats refusés avant d''avoir voté');
select pg_temp.check((public.get_results(-2, '2021-06-01')) ? 'podium' = false,
  'aucun classement renvoyé avant d''avoir voté');

-- ---------------------------------------------------------------- vote pour soi
select pg_temp.check((public.cast_vote(-2, '2021-06-01', 'helene@dougs.fr', -2, 'dev') ->> 'error') = 'self_vote',
  'vote pour soi-même refusé');

-- ---------------------------------------------------------------- vote valide puis double vote
select pg_temp.check((public.cast_vote(-2, '2021-06-01', 'Helene+test@dougs.fr', -3, 'dev-a') ->> 'ok')::boolean,
  'premier vote accepté');
select pg_temp.check((select email from public.votes where voter_id = -2) = 'helene@dougs.fr',
  'email stocké normalisé');
select pg_temp.check((select ip from public.votes where voter_id = -2) = '10.0.0.2'::inet,
  'IP client stockée (premier x-forwarded-for)');
select pg_temp.check((public.cast_vote(-2, '2021-06-01', 'helene@dougs.fr', -4, 'dev-b') ->> 'error') = 'already_voted',
  'double vote refusé (autre navigateur, autre candidat)');
select pg_temp.check((select candidate_id from public.votes where voter_id = -2) = -3,
  'le premier vote n''est pas modifié');
select pg_temp.check((public.identify(-2, '2021-06-01', 'helene@dougs.fr') ->> 'has_voted')::boolean,
  'identify signale « déjà voté »');

-- contrainte en base, même sans passer par la RPC
do $$ begin
  insert into public.votes (voter_id, candidate_id, email) values (-5, -5, 'c@dougs.fr');
  raise exception 'ÉCHEC : la contrainte voter <> candidate n''a pas joué';
exception when check_violation then raise notice 'ok - contrainte CHECK voter_id <> candidate_id';
end $$;

-- ---------------------------------------------------------------- résultats après vote
select pg_temp.as_ip('10.0.0.3');
select public.cast_vote(-4, '2018-04-04', 'diana@dougs.fr', -3, 'dev-c');
select public.cast_vote(-5, '2017-05-05', 'clark@dougs.fr', -1, 'dev-d');
select pg_temp.check((public.get_results(-2, '2021-06-01') ->> 'ok')::boolean,
  'résultats visibles après avoir voté');
select pg_temp.check((public.get_results(-2, '2021-06-01') -> 'podium' -> 0 ->> 'id')::int = -3,
  'le candidat le plus voté est premier du podium');
select pg_temp.check((public.get_results(-2, '2021-06-01') -> 'podium' -> 0 ->> 'votes')::int >= 2,
  'nombre de votes renvoyé');
select pg_temp.check(position('start_date' in public.get_results(-2, '2021-06-01')::text) = 0,
  'get_results ne divulgue pas start_date');
select pg_temp.check((public.get_results(-2, '2000-01-01') ->> 'error') = 'invalid',
  'résultats refusés avec une mauvaise date');

-- ---------------------------------------------------------------- rate-limit par voter_id
select pg_temp.as_ip('10.0.1.1');
select public.identify(-6, '1999-01-01', 'peter@dougs.fr');
select pg_temp.as_ip('10.0.1.2');
select public.identify(-6, '1999-01-02', 'peter@dougs.fr');
select pg_temp.as_ip('10.0.1.3');
select public.identify(-6, '1999-01-03', 'peter@dougs.fr');
select pg_temp.as_ip('10.0.1.4');
select public.identify(-6, '1999-01-04', 'peter@dougs.fr');
select pg_temp.as_ip('10.0.1.5');
select pg_temp.check((public.identify(-6, '1999-01-05', 'peter@dougs.fr') ->> 'error') = 'invalid',
  '5e échec encore « invalid »');
select pg_temp.as_ip('10.0.1.6');
select pg_temp.check((public.cast_vote(-6, '2016-06-06', 'peter@dougs.fr', -1, 'x') ->> 'error') = 'rate_limited',
  'après 5 échecs sur un voter_id, même la bonne date est bloquée (pas d''oracle)');
select pg_temp.check(not exists (select 1 from public.votes where voter_id = -6),
  'aucun vote enregistré pendant le blocage');

-- ---------------------------------------------------------------- rate-limit par IP
select pg_temp.as_ip('10.0.2.1');
select public.identify(-1, '1990-01-01', 'zoe@dougs.fr');
select public.identify(-3, '1990-01-01', 'bruce@dougs.fr');
select public.identify(-4, '1990-01-01', 'diana@dougs.fr');
select public.identify(-5, '1990-01-01', 'clark@dougs.fr');
select public.identify(-1, '1990-01-02', 'zoe@dougs.fr');
select pg_temp.check((public.identify(-3, '2019-03-03', 'bruce@dougs.fr') ->> 'error') = 'rate_limited',
  'après 5 échecs depuis une IP, cette IP est bloquée');
select pg_temp.as_ip('10.0.2.2');
select pg_temp.check((public.identify(-3, '2019-03-03', 'bruce@dougs.fr') ->> 'ok')::boolean,
  'une autre IP n''est pas bloquée');

-- ---------------------------------------------------------------- droits anon
set local role anon;
do $$ begin
  perform 1 from public.employees limit 1;
  raise exception 'ÉCHEC : anon peut lire employees';
exception when insufficient_privilege then raise notice 'ok - anon ne peut pas lire employees';
end $$;
do $$ begin
  perform 1 from public.votes limit 1;
  raise exception 'ÉCHEC : anon peut lire votes';
exception when insufficient_privilege then raise notice 'ok - anon ne peut pas lire votes';
end $$;
do $$ begin
  insert into public.votes (voter_id, candidate_id, email) values (-1, -3, 'z@dougs.fr');
  raise exception 'ÉCHEC : anon peut écrire dans votes';
exception when insufficient_privilege then raise notice 'ok - anon ne peut pas écrire dans votes';
end $$;
do $$ begin
  perform private.now_();
  raise exception 'ÉCHEC : anon peut appeler le schéma private';
exception when insufficient_privilege then raise notice 'ok - anon ne peut pas appeler private.*';
end $$;
select pg_temp.as_ip('10.0.3.1');
select pg_temp.check((select count(*) from public.search_employees('wayne')) = 1,
  'anon peut appeler search_employees');
reset role;

-- ---------------------------------------------------------------- clôture
-- On avance l'horloge serveur après minuit (annulé par le ROLLBACK final).
create or replace function private.now_() returns timestamptz
language sql stable set search_path = '' as $$ select timestamptz '2026-11-27 00:00:01+01' $$;
select pg_temp.as_ip('10.0.4.1');
select pg_temp.check((public.cast_vote(-1, '2020-01-15', 'zoe@dougs.fr', -3, 'late') ->> 'error') = 'closed',
  'vote après clôture (27/11 00:00:01 Paris) refusé');
select pg_temp.check(not exists (select 1 from public.votes where voter_id = -1),
  'aucun vote enregistré après clôture');
select pg_temp.check((public.get_results(-2, '2021-06-01') ->> 'closed')::boolean,
  'résultats marqués finaux après clôture');

create or replace function private.now_() returns timestamptz
language sql stable set search_path = '' as $$ select timestamptz '2026-11-26 23:59:59+01' $$;
select pg_temp.check((public.cast_vote(-1, '2020-01-15', 'zoe@dougs.fr', -3, 'last') ->> 'ok')::boolean,
  'vote à 23:59:59 le 26/11 encore accepté');

rollback;
\o
\echo 'Tous les tests SQL sont passés.'
