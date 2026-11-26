# 🎭 Concours de déguisement Dougs 2026

Site de vote mobile (GitHub Pages, HTML/CSS/JS vanilla, aucun build) adossé à Supabase.
**Clôture : 27/11/2026 à 00:00 (Europe/Paris)**, donc dernier vote possible le 26/11 à 23:59:59. La clôture est vérifiée par le serveur, pas par le navigateur.

Habillage années 90/2000 posé par-dessus le design system Dougs. Les tokens (couleurs, Open Sans / Lexend, grille 8pt, bouton 4 px) sont repris de `dougs-front` (`libs/assets/styles/abstracts/_variables.scss`), voir `site/assets/css/dougs-tokens.css`.

```
site/                      → publié tel quel sur GitHub Pages
  index.html
  assets/css/dougs-tokens.css   tokens du DS Dougs (ne pas modifier)
  assets/css/app.css            couche rétro (Win98, Nokia, Minitel, Game Boy…)
  assets/js/                    app, API RPC, combobox ARIA, stockage
  assets/vendor/qrcode.js       qrcode-generator (MIT)
supabase/migrations/0001_init.sql   tables, RLS, RPC (idempotent)
supabase/tests/                     tests SQL des RPC
scripts/import-employees.mjs        import Lucca → Supabase
scripts/dev-server.mjs              serveur local qui imite PostgREST (tests)
scripts/screenshots.mjs             parcours Playwright mobile + captures
.github/workflows/deploy.yml        tests → migration PROD → Pages
```

## Modèle de sécurité

- **RLS activé sur toutes les tables, aucune policy**, et `revoke all` pour `anon`/`authenticated`. Le front ne lit ni n'écrit aucune table.
- Tout passe par 5 RPC `security definer` avec `search_path = ''` (tout est qualifié). Les helpers sont dans le schéma `private`, non exposé et non exécutable par `anon`.

| RPC | Rôle |
|---|---|
| `get_status()` | heure serveur, clôture, nombre total de votes (compteur) |
| `search_employees(q)` | id, nom, département, avatar ; `limit 20`, insensible aux accents/casse (`unaccent`) ; **jamais `start_date`** |
| `identify(p_email, p_start_date)` | vérifie l'identité (email + **mois/année** d'arrivée, le jour est ignoré), renvoie `has_voted` |
| `cast_vote(p_email, p_start_date, p_candidate_id, p_device_token)` | le vote |
| `get_results(p_email, p_start_date)` | classement, **seulement si ce votant a déjà voté** (podium avec avatars + autres avec nombre de votes) |

Contrôles de `cast_vote`, dans l'ordre :
1. `now() < 2026-11-27 00:00:00+01` (heure serveur) ;
2. email `@dougs.fr` normalisé (minuscules, sans espaces, sans `+tag`) ;
3. limite de 5 échecs par votant **et** 30 échecs par IP sur 15 minutes (tout le bureau partage une IP) ;
4. `start_date` égale à celle de la base ;
5. candidat ≠ votant ;
6. pas déjà voté. La clé primaire `votes.voter_id` en est la garantie : un vote par personne, quel que soit le navigateur.

Le rate-limit (3) est volontairement évalué **avant** la comparaison de date (4). Dans l'ordre inverse, une personne bloquée verrait « bloqué » avec la bonne date et « invalide » avec une mauvaise : le blocage servirait d'oracle pour deviner la date.

Les erreurs sont génériques (`invalid` pour « personne inconnue », « mauvaise date » ou « mauvais email »). `already_voted` n'est renvoyé qu'après une identification réussie. Les fonctions **renvoient** les erreurs au lieu de les lever : l'échec journalisé dans `vote_attempts` n'est ainsi pas annulé.

L'IP est lue dans les en-têtes transmis par PostgREST (`cf-connecting-ip`, sinon le premier `x-forwarded-for`).

Côté client, `voter_id`, `device_token`, date et email sont gardés en triple (cookie + localStorage + IndexedDB). Rouvrir le site ramène donc aux résultats, jamais à l'écran de vote, et il n'y a pas de bouton « se déconnecter ». C'est du **confort** : vider le navigateur et se ré-identifier mène aux résultats, puisque le serveur sait déjà que la personne a voté.

Seule la clé anon/publishable est dans le front. Le workflow refuse de publier une clé `service_role` / `sb_secret_`, ainsi que tout fichier `employees*` dans `site/`.

## Compte de test

`steve.jobs@dougs.fr` + `01/1970` (id -1970, `is_test = true`, créé par la migration) permet de tester tout le parcours en prod : il n’apparaît pas dans la recherche, on ne peut pas voter pour lui, il voit le classement sans voter (bouton « Voir le classement ») et son vote n’est compté ni dans le classement ni dans le compteur. Pour rejouer le test : `delete from public.votes where voter_id = -1970;`

## ⚠️ Limite connue : la date d'arrivée n'est pas un secret fort

La date d'arrivée chez Dougs se devine (annonce d'arrivée sur Slack, ancienneté connue…). Un·e collègue pourrait donc voter **à la place** d'une autre personne qui n'a pas encore voté. Deux mitigations seulement :
- le rate-limit : 5 essais par personne et 30 par IP toutes les 15 min ;
- la trace en base : email saisi, IP et `device_token` de chaque vote, pour un audit a posteriori.

**Option plus solide** : remplacer « date d'arrivée + email » par un **OTP email Supabase Auth** (`signInWithOtp`, code à 6 chiffres) restreint à `@dougs.fr`. Il faudrait alors :
- un hook « Before User Created » ou un trigger qui refuse les domaines autres que `dougs.fr` ;
- une colonne `employees.email`, pour faire le lien email ↔ `voter_id` ;
- que `cast_vote` lise `auth.jwt() ->> 'email'` au lieu de la date, avec une policy sur `authenticated`.

L'identité est alors prouvée par la possession de la boîte mail. Coût : un SMTP configuré (Supabase limite ses emails par défaut), et l'export Lucca doit contenir les vrais emails (dans `employees.json` actuel, ils sont générés par motif, `emailSource: "pattern"`).

Autre point d'attention : **5 échecs par IP**, c'est peu si tout le monde vote depuis le Wi-Fi du bureau (une seule IP publique) ou depuis le même opérateur 4G (CGNAT). Pour assouplir sans redéployer :

```sql
create or replace function private.max_failures_per_ip() returns int
language sql immutable set search_path = '' as $$ select 30 $$;
```

## Mise en place

### 1. Projet Supabase
1. Créer un projet (région `eu-west-3` Paris de préférence).
2. *Project Settings → API* : noter l'URL `https://<ref>.supabase.co` et la clé **anon** (ou *publishable*, `sb_publishable_…`).
3. *Project Settings → Database* : copier la chaîne de connexion (pooler, port 6543 ou 5432).

### 2. Dépôt GitHub
*Settings → Environments → `PROD`* :
- **secret** `DATABASE_CONNECTION_STRING` : la chaîne de connexion. À mettre en *secret* plutôt qu'en *variable*, car une variable s'affiche en clair dans les logs. Le workflow accepte les deux.
- **variable** `SUPABASE_ANON_KEY` : clé anon/publishable (publique, elle finit dans le JS).
- **variable** `SUPABASE_URL` (facultatif) : déduite de la chaîne de connexion sinon.

*Settings → Pages → Build and deployment → Source* : **GitHub Actions**.

Si l'environnement `PROD` a une règle « Deployment branches », y autoriser `main`.

### 3. Base de données
Le workflow applique `supabase/migrations/*.sql` (idempotent) à chaque push sur `main`, après les tests. En manuel :

```bash
psql "$DATABASE_CONNECTION_STRING" -v ON_ERROR_STOP=1 -f supabase/migrations/0001_init.sql
```

### 4. Import des collaborateurs (Lucca)
1. Sur https://dougs-rh.ilucca.net (connecté), lancer le snippet d'export dans la console : il télécharge `employees.json`.
2. Charger le fichier :

```bash
npm install
```

```bash
DATABASE_CONNECTION_STRING='postgresql://…' npm run import -- ~/Downloads/employees.json
```

- Upsert par `id`, relançable. Les formats `start` et `startDate` sont acceptés.
- `--dry-run` : contrôle seul. `--prune` : retire les personnes absentes du fichier, sauf si elles ont voté ou reçu un vote.
- Le script signale les dates d'arrivée suspectes (< 1990). Dans l'export actuel, 2 personnes ont `1900-01-01` : elles devront saisir le 01/01/1900, ou il faut corriger la date dans Lucca puis réimporter.
- 🔒 **`employees.json` ne doit jamais être commité ni servi** : il est dans `.gitignore`, et le workflow échoue s'il trouve un fichier `employees*` dans `site/`.

### 5. Déploiement
Push sur `main` → `test-sql` → `migrate` (PROD) → `build` (génère `config.js`) → `deploy` (Pages).
URL : `https://<owner>.github.io/dougs-concours-deguisement-2026/`.

## Tests

### SQL / RPC
Sur un Postgres **jetable** (le workflow utilise un conteneur `postgres:16`) :

```bash
DATABASE_CONNECTION_STRING=postgresql://postgres:postgres@localhost:5432/postgres npm run test:sql
```

`supabase/tests/rpc.test.sql` tourne dans une transaction annulée. Il couvre (39 assertions) :
- vote double refusé ;
- vote pour soi refusé (RPC et contrainte `CHECK`) ;
- vote après clôture refusé, et vote à 23:59:59 accepté (l'horloge `private.now_()` est surchargée dans la transaction) ;
- résultats refusés avant d'avoir voté ;
- erreurs génériques ;
- rate-limit par personne et par IP, sans oracle ;
- normalisation de l'email ;
- recherche sans accents ;
- `anon` ne peut ni lire ni écrire les tables, ni appeler `private.*`.

### Parcours mobile (Playwright)
Sur une base locale avec la migration et l'import :

```bash
DATABASE_CONNECTION_STRING=postgresql://postgres@localhost:5432/concours npm run dev
```

Puis, dans un autre terminal :

```bash
VOTER_QUERY="prénom nom" VOTER_DATE=MM/AAAA VOTER_EMAIL=prenom.nom@dougs.fr CANDIDATE_QUERY="autre" npm run screenshots
```

Le parcours vérifie :
- la carte desktop avec QR ;
- l'absence de scroll horizontal en 360 et 390 px ;
- les cibles tactiles ≥ 44 px ;
- l'ARIA de la combobox au clavier ;
- l'erreur générique sur une mauvaise date ;
- le vote, puis les résultats ;
- le retour aux résultats après rechargement, même sans localStorage/IndexedDB (le cookie suffit) ;
- le « déjà voté » depuis un navigateur vierge.

Les captures sont écrites dans `screenshots/`.

## Exploitation

```sql
-- Participation
select count(*) from public.votes;
-- Classement brut
select e.first_name, e.last_name, count(*) from public.votes v join public.employees e on e.id = v.candidate_id group by 1,2 order by 3 desc;
-- Débloquer quelqu'un (trop d'échecs)
delete from public.vote_attempts where voter_id = 123;
-- Audit : plusieurs votants depuis un même appareil
select device_token, count(*) from public.votes group by 1 having count(*) > 1;
```

Il n'y a pas de Realtime : la page de résultats interroge `get_results` toutes les 10 s, et seulement quand l'onglet est visible. Après minuit, les résultats affichés sont finaux et le polling s'arrête.
