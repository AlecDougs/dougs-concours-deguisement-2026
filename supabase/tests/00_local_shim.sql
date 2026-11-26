-- Uniquement pour un Postgres « nu » (CI, poste local) : recrée les rôles que
-- Supabase fournit d'office. Ne jamais jouer sur la base Supabase.
do $$
begin
  if not exists (select 1 from pg_roles where rolname = 'anon') then
    create role anon nologin;
  end if;
  if not exists (select 1 from pg_roles where rolname = 'authenticated') then
    create role authenticated nologin;
  end if;
  if not exists (select 1 from pg_roles where rolname = 'service_role') then
    create role service_role nologin bypassrls;
  end if;
end $$;
grant usage on schema public to anon, authenticated;
-- Supabase accorde par défaut tous les droits sur les nouvelles tables à anon :
-- on reproduit ce comportement pour vérifier que la migration les retire bien.
alter default privileges in schema public grant all on tables to anon, authenticated;
