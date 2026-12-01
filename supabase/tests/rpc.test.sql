-- Tests des RPC. Tout se passe dans une transaction annulée à la fin :
-- aucune donnée de test ne reste, on peut le jouer sur n'importe quelle base
-- où la migration est appliquée. Le moindre échec lève une exception
-- (psql -v ON_ERROR_STOP=1 => code de sortie ≠ 0).
\set ON_ERROR_STOP 1
\set QUIET 1
\o /dev/null
begin;

-- Horloge figée au 26/11/2026 12:00 Paris (vote ouvert), quel que soit le jour où
-- les tests tournent. Annulé par le ROLLBACK final.
create or replace function private.now_() returns timestamptz
language sql stable set search_path = '' as $$ select timestamptz '2026-11-26 12:00:00+01' $$;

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
insert into public.employees (id, first_name, last_name, department, avatar, start_date, email) values
  (-1, 'Zoé',     'Testé',    'QA',   'data:image/jpeg;base64,AAA', '2020-01-15', 'zoe.teste@dougs.fr'),
  (-2, 'Hélène',  'Ëssai',    'QA',   null,                         '2021-06-01', 'helene.essai@dougs.fr'),
  (-3, 'Bruce',   'Wayne',    'Tech', null,                         '2019-03-03', 'bruce.wayne@dougs.fr'),
  (-4, 'Diana',   'Prince',   'Tech', null,                         '2018-04-04', 'diana.prince@dougs.fr'),
  (-5, 'Clark',   'Kent',     'Tech', null,                         '2017-05-05', 'clark.kent@dougs.fr'),
  (-6, 'Peter',   'Parker',   'Tech', null,                         '2016-06-06', 'peter.parker@dougs.fr');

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
                and p.parameter_name in ('start_date', 'email')),
  'search_employees ne renvoie jamais start_date ni email');
select pg_temp.check((select count(*) from public.search_employees('steve jobs')) = 0,
  'le compte de test n''apparaît pas dans la recherche');

-- ---------------------------------------------------------------- identification (email + mois/année)
select pg_temp.check((public.identify('zoe.teste@dougs.fr', '2020-01-15') ->> 'ok')::boolean,
  'identification correcte acceptée (date exacte)');
select pg_temp.check((public.identify('Zoe.Teste@DOUGS.fr', '2020-01-01') ->> 'ok')::boolean,
  'identification par mois/année seulement (jour ignoré, casse ignorée)');
select pg_temp.check((public.identify('zoe.teste@dougs.fr', '2020-01-01') -> 'voter' ->> 'id')::int = -1,
  'identify renvoie le votant');
select pg_temp.check((public.identify('zoe.teste@gmail.com', '2020-01-01') ->> 'error') = 'invalid',
  'email hors @dougs.fr refusé');
select pg_temp.check(private.normalize_email('  Zoe.Teste+costume@DOUGS.fr ') = 'zoe.teste@dougs.fr',
  'email normalisé (minuscules, sans +tag, sans espaces)');
select pg_temp.check((public.identify('zoe.teste@dougs.fr', '2020-02-01') ->> 'error') = 'invalid',
  'mauvais mois => erreur générique « invalid »');
select pg_temp.check((public.identify('zoe.teste@dougs.fr', '2021-01-01') ->> 'error') = 'invalid',
  'mauvaise année => erreur générique « invalid »');
select pg_temp.check((public.identify('inconnu.total@dougs.fr', '2020-01-01') ->> 'error') = 'invalid',
  'email inconnu => même erreur générique');

-- ---------------------------------------------------------------- résultats avant vote
select pg_temp.as_ip('10.0.0.2');
select pg_temp.check((public.get_results('helene.essai@dougs.fr', '2021-06-01') ->> 'error') = 'not_voted',
  'résultats refusés avant d''avoir voté');
select pg_temp.check((public.get_results('helene.essai@dougs.fr', '2021-06-01')) ? 'podium' = false,
  'aucun classement renvoyé avant d''avoir voté');

-- ---------------------------------------------------------------- vote pour soi
select pg_temp.check((public.cast_vote('helene.essai@dougs.fr', '2021-06-01', -2, 'dev') ->> 'error') = 'self_vote',
  'vote pour soi-même refusé');

-- ---------------------------------------------------------------- vote valide puis double vote
select pg_temp.check((public.cast_vote('Helene.Essai+test@dougs.fr', '2021-06-15', -3, 'dev-a') ->> 'ok')::boolean,
  'premier vote accepté');
select pg_temp.check((select email from public.votes where voter_id = -2) = 'helene.essai@dougs.fr',
  'email stocké normalisé');
select pg_temp.check((select ip from public.votes where voter_id = -2) = '10.0.0.2'::inet,
  'IP client stockée (premier x-forwarded-for)');
select pg_temp.check((public.cast_vote('helene.essai@dougs.fr', '2021-06-01', -4, 'dev-b') ->> 'error') = 'already_voted',
  'double vote refusé (autre navigateur, autre candidat)');
select pg_temp.check((select candidate_id from public.votes where voter_id = -2) = -3,
  'le premier vote n''est pas modifié');
select pg_temp.check((public.identify('helene.essai@dougs.fr', '2021-06-01') ->> 'has_voted')::boolean,
  'identify signale « déjà voté »');

-- contrainte en base, même sans passer par la RPC
do $$ begin
  insert into public.votes (voter_id, candidate_id, email) values (-5, -5, 'c@dougs.fr');
  raise exception 'ÉCHEC : la contrainte voter <> candidate n''a pas joué';
exception when check_violation then raise notice 'ok - contrainte CHECK voter_id <> candidate_id';
end $$;

-- ---------------------------------------------------------------- résultats après vote
select pg_temp.as_ip('10.0.0.3');
select public.cast_vote('diana.prince@dougs.fr', '2018-04-01', -3, 'dev-c');
select public.cast_vote('clark.kent@dougs.fr', '2017-05-01', -1, 'dev-d');
select pg_temp.check((public.get_results('helene.essai@dougs.fr', '2021-06-01') ->> 'ok')::boolean,
  'résultats visibles après avoir voté');
select pg_temp.check((public.get_results('helene.essai@dougs.fr', '2021-06-01') -> 'podium' -> 0 ->> 'id')::int = -3,
  'le candidat le plus voté est premier du podium');
select pg_temp.check((public.get_results('helene.essai@dougs.fr', '2021-06-01') -> 'podium' -> 0 ->> 'votes')::int >= 2,
  'nombre de votes renvoyé');
select pg_temp.check(position('start_date' in public.get_results('helene.essai@dougs.fr', '2021-06-01')::text) = 0,
  'get_results ne divulgue pas start_date');
select pg_temp.check(position('@dougs.fr' in public.get_results('helene.essai@dougs.fr', '2021-06-01')::text) = 0,
  'get_results ne divulgue pas les emails');
select pg_temp.check((public.get_results('helene.essai@dougs.fr', '2000-01-01') ->> 'error') = 'invalid',
  'résultats refusés avec un mauvais mois');

-- ---------------------------------------------------------------- compte de test (Steve Jobs)
select pg_temp.as_ip('10.0.0.4');
select pg_temp.check((public.identify('steve.jobs@dougs.fr', '1970-01-01') ->> 'ok')::boolean,
  'compte de test : steve.jobs@dougs.fr + 01/1970 accepté');
select pg_temp.check((public.identify('steve.jobs@dougs.fr', '1970-01-01') ->> 'is_test')::boolean,
  'compte de test : identify le signale (is_test)');
select pg_temp.check(not (public.identify('zoe.teste@dougs.fr', '2020-01-01') ->> 'is_test')::boolean,
  'compte normal : is_test = false');
select pg_temp.check((public.get_results('steve.jobs@dougs.fr', '1970-01-01') ->> 'ok')::boolean,
  'compte de test : classement visible sans avoir voté');
select pg_temp.check((public.get_results('steve.jobs@dougs.fr', '1970-01-01') ->> 'my_candidate_id') is null,
  'compte de test : aucun vote à lui avant de voter');
select pg_temp.check((public.cast_vote('zoe.teste@dougs.fr', '2020-01-01', -1970, 'x') ->> 'error') = 'invalid_candidate',
  'compte de test : impossible de voter pour lui');
select pg_temp.check((public.cast_vote('steve.jobs@dougs.fr', '1970-01-01', -5, 'test') ->> 'ok')::boolean,
  'compte de test : peut voter');
select pg_temp.check(position('"Kent"' in public.get_results('steve.jobs@dougs.fr', '1970-01-01')::text) = 0,
  'compte de test : son vote n''apparaît pas dans le classement');
select pg_temp.check((public.get_results('steve.jobs@dougs.fr', '1970-01-01') ->> 'total_votes')::int = 3,
  'compte de test : son vote n''est pas compté dans le total');
select pg_temp.check((public.get_status() ->> 'votes')::int = 3,
  'compte de test : son vote n''est pas compté dans le compteur public');

-- ---------------------------------------------------------------- transfert Dougs Group (contrat au 01/05/2026)
insert into public.employees (id, first_name, last_name, department, avatar, start_date, email) values
  (-7, 'Rudy', 'Transfert', 'SG', null, '2026-05-01', 'rudy.transfert@dougs.fr'),
  (-8, 'Nina', 'Mai',       'SG', null, '2026-05-18', 'nina.mai@dougs.fr');
select pg_temp.as_ip('10.0.5.1');
select pg_temp.check((public.identify('rudy.transfert@dougs.fr', '2024-06-01') ->> 'ok')::boolean,
  'transfert : un mois antérieur (06/2024) est accepté');
select pg_temp.check((public.identify('rudy.transfert@dougs.fr', '2026-05-01') ->> 'ok')::boolean,
  'transfert : 05/2026 est accepté');
select pg_temp.check((public.identify('rudy.transfert@dougs.fr', '2026-06-01') ->> 'error') = 'invalid',
  'transfert : un mois postérieur (06/2026) est refusé');
select pg_temp.check((public.identify('nina.mai@dougs.fr', '2024-06-01') ->> 'error') = 'invalid',
  'arrivée réelle en mai 2026 (hors 01/05) : la règle stricte s''applique');
select pg_temp.check((public.identify('nina.mai@dougs.fr', '2026-05-01') ->> 'ok')::boolean,
  'arrivée réelle en mai 2026 : 05/2026 accepté');
update public.employees set slack_start_date = '2024-06-12' where id = -7;
select pg_temp.as_ip('10.0.5.2');
select pg_temp.check((public.identify('rudy.transfert@dougs.fr', '2024-06-01') ->> 'ok')::boolean,
  'transfert + Slack : le mois du premier message est accepté');
select pg_temp.check((public.identify('rudy.transfert@dougs.fr', '2024-04-01') ->> 'ok')::boolean,
  'transfert + Slack : jusqu''à 2 mois avant le premier message accepté');
select pg_temp.check((public.identify('rudy.transfert@dougs.fr', '2024-03-01') ->> 'error') = 'invalid',
  'transfert + Slack : 3 mois avant le premier message refusé');
select pg_temp.check((public.identify('rudy.transfert@dougs.fr', '2024-07-01') ->> 'error') = 'invalid',
  'transfert + Slack : après le premier message refusé');
select pg_temp.as_ip('10.0.5.3');
select pg_temp.check((public.identify('rudy.transfert@dougs.fr', '2026-05-01') ->> 'error') = 'invalid',
  'transfert + Slack : 05/2026 n''est plus accepté par défaut');

-- ---------------------------------------------------------------- rate-limit par votant
select pg_temp.as_ip('10.0.1.1');
select public.identify('peter.parker@dougs.fr', '1999-01-01');
select pg_temp.as_ip('10.0.1.2');
select public.identify('peter.parker@dougs.fr', '1999-02-01');
select pg_temp.as_ip('10.0.1.3');
select public.identify('peter.parker@dougs.fr', '1999-03-01');
select pg_temp.as_ip('10.0.1.4');
select public.identify('peter.parker@dougs.fr', '1999-04-01');
select pg_temp.as_ip('10.0.1.5');
select pg_temp.check((public.identify('peter.parker@dougs.fr', '1999-05-01') ->> 'error') = 'invalid',
  '5e échec encore « invalid »');
select pg_temp.as_ip('10.0.1.6');
select pg_temp.check((public.cast_vote('peter.parker@dougs.fr', '2016-06-01', -1, 'x') ->> 'error') = 'rate_limited',
  'après 5 échecs sur un votant, même le bon mois est bloqué (pas d''oracle)');
select pg_temp.check(not exists (select 1 from public.votes where voter_id = -6),
  'aucun vote enregistré pendant le blocage');

-- ---------------------------------------------------------------- rate-limit par IP
select pg_temp.as_ip('10.0.2.1');
select public.identify('zoe.teste@dougs.fr', '1990-01-01');
select public.identify('bruce.wayne@dougs.fr', '1990-01-01');
select public.identify('diana.prince@dougs.fr', '1990-01-01');
select public.identify('zoe.teste@dougs.fr', '1990-02-01');
select public.identify('inconnu' || g || '@dougs.fr', '1990-01-01') from generate_series(1, 25) g;
select pg_temp.check((public.identify('bruce.wayne@dougs.fr', '2019-03-01') ->> 'ok')::boolean,
  'après 29 échecs depuis une IP, elle n''est pas encore bloquée (seuil à 30)');
select public.identify('inconnu.final@dougs.fr', '1990-01-01');
select pg_temp.check((public.identify('bruce.wayne@dougs.fr', '2019-03-01') ->> 'error') = 'rate_limited',
  'après 30 échecs depuis une IP (emails inconnus compris), cette IP est bloquée');
select pg_temp.as_ip('10.0.2.2');
select pg_temp.check((public.identify('bruce.wayne@dougs.fr', '2019-03-01') ->> 'ok')::boolean,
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
select pg_temp.check((public.get_final_results() ->> 'error') = 'not_closed',
  'classement public refusé avant la clôture');
select pg_temp.check(not (public.get_final_results() ? 'podium'),
  'aucun classement public avant la clôture');
reset role;

-- ---------------------------------------------------------------- clôture
-- On avance l'horloge serveur après minuit (annulé par le ROLLBACK final).
create or replace function private.now_() returns timestamptz
language sql stable set search_path = '' as $$ select timestamptz '2026-11-27 00:00:01+01' $$;
select pg_temp.as_ip('10.0.4.1');
select pg_temp.check((public.cast_vote('zoe.teste@dougs.fr', '2020-01-15', -3, 'late') ->> 'error') = 'closed',
  'vote après clôture (27/11 00:00:01 Paris) refusé');
select pg_temp.check(not exists (select 1 from public.votes where voter_id = -1),
  'aucun vote enregistré après clôture');
select pg_temp.check((public.get_results('helene.essai@dougs.fr', '2021-06-01') ->> 'closed')::boolean,
  'résultats marqués finaux après clôture');
set local role anon;
select pg_temp.check((public.get_final_results() ->> 'ok')::boolean,
  'après clôture : classement visible par tous, sans identification');
select pg_temp.check((public.get_final_results() -> 'podium' -> 0 ->> 'id')::int = (public.get_results('helene.essai@dougs.fr', '2021-06-01') -> 'podium' -> 0 ->> 'id')::int,
  'après clôture : même podium que pour les votants');
select pg_temp.check((public.get_final_results() ->> 'total_votes')::int = (public.get_results('helene.essai@dougs.fr', '2021-06-01') ->> 'total_votes')::int,
  'après clôture : même total de votes');
select pg_temp.check(position('start_date' in public.get_final_results()::text) = 0
                     and position('email' in public.get_final_results()::text) = 0,
  'classement public sans date d''arrivée ni email');
reset role;

create or replace function private.now_() returns timestamptz
language sql stable set search_path = '' as $$ select timestamptz '2026-11-26 23:59:59+01' $$;
select pg_temp.check((public.cast_vote('zoe.teste@dougs.fr', '2020-01-15', -3, 'last') ->> 'ok')::boolean,
  'vote à 23:59:59 le 26/11 encore accepté');

rollback;
\o
\echo 'Tous les tests SQL sont passés.'
