# HERB8 - Helping Explore Regional Biodiversity of Herbs in Region VIII

## Introduction
### Welcome to the repository for Herb8! 
Herb8 is a web project that is meant to serve as an information management system for herbs within Region 8, where users can do the following actions:
- Search for an herb and look up its profile, where it can be found, and what recipes it can be made with.
- Identify which herbs are found in a municipality or province.
- View the Region's overall herb insights such as species count, municipality comparison, and species/genus/family distributions.
- Contribute a new herb species found within the region.
- Contribute an occurrence of a herb at a location.
- Contribute a new recipe that includes one or multiple herbs.

### Note: 
- Users must be registered to an account in order to make a herb, occurrence, or recipe contribution.
- Contributions will first go through admin reviews for approval.
- Pending Contributions: Will not be reflected on the site.
- Approved Contributions: Will immediately be reflected on the site.
- Rejected Contributions: Will be deleted. 

## Technology Stack
| Part | Technology Used |
|---|---|
| Frontend | HTML, CSS, JavaScript | 
| Backend | Bun + TypeScript |
| Database | SQLite `(bun:sqlite)` |

## Environment Setup
The following steps detail how the website is to be initialized and run:
1. Install [Bun](https://bun.sh) into your computer.
2. Run `bun install` to install dependencies.
3. Run `bun run seed:reset` to wipe `db.sqlite` and run the entire import pipeline.
4. Lastly, run `bun run start` to start the Express server (alias for `bun run server.ts`).

### Pipeline steps (in order)
The orchestrator (`scripts/seed.ts`) just runs these as `bun run` subprocesses, so each script remains runnable on its own (`bun run scripts/<file>.ts`).

| id | Script | What it does |
|---|---|---|
| `setup`       | `setup-db.ts`               | Create / migrate database tables. |
| `geo`         | `import-data.ts`            | Import 2023 PSGC geographic features (region / province / municipality / barangay). Tacloban City's polygon is missing in the 2023 dataset, so it's patched in from the 2019 dataset and re-keyed to PSGC `803747000`. |
| `herbolario`  | `import-herbolario.ts`      | Import the Herbolario v.1 dataset (GBIF DOI `10.15468/hj76g7`, CC BY-NC 4.0 - Tanalgo et al., USM). Downloads the Darwin Core Archive, point-in-polygons each occurrence against the Region VIII municipality geometries, and populates `species` + `species_occurrences` as already-approved data. |
| `discovery`   | `import-gbif-discovery.ts`  | Discover *new* herb / spice species in Region VIII via a curated list of culinary/medicinal genera + a few herb-dominant families. Inserts new `species` rows and their occurrences via `INSERT OR IGNORE`. Cache: `data/gbif-discovery-cache/`. |
| `occurrences` | `import-gbif-region8.ts`    | Enrich every species' occurrences from the broader GBIF corpus (herbaria, iNaturalist research-grade, etc.) inside the Region VIII bbox. Reuses the `species/match` cache. Cache: `data/gbif-region8-cache/`. |
| `vernacular`  | `import-vernacular-names.ts`| Backfill ordered local names from GBIF's `vernacularNames` endpoint, using Region VIII language tags: Waray, Cebuano, Tagalog, and English. The first name is mirrored to `species.local_name` for default list display. Cache: `data/vernacular-cache/`. |
| `images`      | `import-species-images.ts`  | Backfill `species.image_url` + `species.image_attribution` from the iNaturalist taxa API. Cache: `data/image-cache/`. The profile page falls back to an inline placeholder when an image is missing or fails to load. |

### Pipeline shortcuts
| Command | What it does |
|---|---|
| `bun run seed` | Run every step in order against the existing DB (no wipe). |
| `bun run seed:reset` | Delete `db.sqlite` first, then run every step. |
| `bun run seed:list` | Print the step list and exit. |
| `bun run seed -- --only=<id>` | Run a single step. |
| `bun run seed -- --skip=<id1>,<id2>` | Skip one or more steps. |
| `bun run seed -- --from=<id>` | Start at a step and continue. |
| `bun run seed -- --force` | Forwarded to each step (e.g. ignore HTTP caches). |

### Auth (prototype)
Auth is deliberately minimal because this is a prototype. Users register / log in with a username and password; the server stores the username in an HMAC-signed cookie (`herb8_user`) rather than tracking sessions in the database. The cookie is tamper-proof but the scheme has no session revocation - logout only clears the cookie on the current browser. Replace with a real session/JWT layer before shipping.

Role is derived from the username at request time: any name listed in the `HERB8_ADMIN_USERS` env var (comma-separated, default `admin`) is treated as an admin; everyone else is a contributor.

Set `HERB8_COOKIE_SECRET` in the environment to something non-default before running in any shared setting.

```
HERB8_ADMIN_USERS=admin,bob HERB8_COOKIE_SECRET=some-long-random-string bun run server.ts
```

## Backend API
### Geographic (GeoJSON):
- `GET /api/regions/:region/provinces` - provinces by region.
- `GET /api/regions/:region/municipalities` - municipalities by region.
- `GET /api/regions/:region/municipalities/biodiversity` - municipalities by region with `species_count` and `density` merged into each feature's properties (choropleth feed).

### Biodiversity:
- `GET /api/municipalities/:id/species` - species in a municipality.
- `GET /api/species?search=&genus=&family=&limit=&offset=` - all species within the database.
- `GET /api/species/genera` - all genera within the database.
- `GET /api/species/families` - all families within the database.
- `GET /api/species/search/approved?q=&limit=&offset=` - approved species search for contribution selectors.
- `GET /api/species/:id` - specific species information.
- `GET /api/species/:id/recipes` - approved recipes linked to a specific species.
- `POST /api/aggregate` - body `{ "municipalities": [<psgc>, ...] }`, returns species count, species unique to the group, and top genera.

### Authentication (cookie-based - the browser will carry `herb8_user` automatically after register/login):
- `POST /api/auth/register` - `{ username, password }` (username 3–32 chars of letters/digits/`._-`, password ≥ 8 chars). Creates a contributor and sets the auth cookie.
- `POST /api/auth/login` - `{ username, password }`, sets the auth cookie on success.
- `POST /api/auth/logout` - clears the cookie.
- `GET /api/auth/me` - returns the logged-in user, or 401.

### Contributor submissions (require login). 
New rows enter as `status: "pending"` and are excluded from all public read endpoints until an admin approves them.
- `POST /api/species` - body `{ scientific_name, genus, family, local_name?, local_names?, plant_description?, propagation?, culinary_uses?, description?, image_url?, image_attribution? }`; `local_names` is ordered, with the first name used as the primary list label. Entries may be strings or `{ name, language }`.
- `POST /api/occurrences` - body `{ species_id, municipality_id }`.
- `POST /api/recipes` - body `{ title, species_ids, ingredients, steps, creators?, image_url?, image_credit? }`.

### Admin-only (require the logged-in username to be in `HERB8_ADMIN_USERS`):
- `GET /api/submissions?type=species|occurrence|recipe&status=pending|approved|rejected&limit=&offset=` - list pending or approved submission queues.
- `POST /api/submissions/species/:id/approve` / `POST /api/submissions/species/:id/reject` - approve or reject a species submission.
- `POST /api/submissions/occurrences/:id/approve` / `POST /api/submissions/occurrences/:id/reject` - approve or reject an occurrence submission.
- `POST /api/submissions/recipes/:id/approve` / `POST /api/submissions/recipes/:id/reject` - approve or reject a recipe submission.
- `DELETE /api/submissions/species/:id` - delete a species and its related occurrences/recipe links.
- `DELETE /api/submissions/occurrences/:id` - delete an occurrence.
- `DELETE /api/submissions/recipes/:id` - delete a recipe.
- `PATCH /api/submissions/species/:id` - update a species' information.
- `PATCH /api/submissions/occurrences/:id` - update an occurrence's information.

Approving or rejecting a submission invalidates the biodiversity choropleth cache so subsequent `/api/regions/:region/municipalities/biodiversity` requests reflect the change.
