import { Database } from 'bun:sqlite';
import express, { type NextFunction, type Request, type Response } from 'express';
import crypto from 'crypto';
import path from 'path';
import {
    getMunicipalitiesByRegion,
    getMunicipalitiesByRegionWithBiodiversity,
    getProvincesByRegion,
} from './db/db';
import {
    attachLocalNames,
    deleteOccurrenceSubmission,
    deleteRecipeSubmission,
    deleteSpeciesSubmission,
    getAggregateForMunicipalities,
    getAllSpecies,
    getRecipesBySpecies,
    getFamiliesList,
    getGeneraList,
    getMunicipalitiesForSpecies,
    getSpeciesById,
    getSpeciesByMunicipality,
    listSubmissions,
    searchApprovedSpecies,
    setOccurrenceStatus,
    setRecipeStatus,
    setSpeciesStatus,
    submitOccurrence,
    submitSpecies,
    SubmissionError,
    type SubmissionStatus,
    updateOccurrenceSubmission,
    updateSpeciesSubmission,
    createBiodiversityTables,
} from './db/biodiversity';
import {
    AuthError,
    registerUser,
    userExists,
    verifyLogin,
    type PublicUser,
} from './db/auth';

const app = express();
const port = 3000;

const db = new Database(path.join(__dirname, 'db.sqlite'), { readwrite: true });
db.run('PRAGMA foreign_keys = ON;');
createBiodiversityTables(db);

// Prototype auth: identity lives in a signed cookie holding the username.
// Admin role is granted to any username in HERB8_ADMIN_USERS (comma-
// separated, default "admin"). The cookie is HMAC-signed so clients can't
// swap usernames, but there is no session store — logout is best-effort
// (the server clears the cookie on the current browser only). Replace this
// with a real session/JWT layer before shipping.
const ADMIN_USERNAMES = new Set(
    (process.env.HERB8_ADMIN_USERS ?? 'admin')
        .split(',')
        .map((s) => s.trim())
        .filter(Boolean)
);

const COOKIE_NAME = 'herb8_user';
const COOKIE_SECRET =
    process.env.HERB8_COOKIE_SECRET ??
    'herb8-prototype-dev-secret-do-not-use-in-production';
const COOKIE_MAX_AGE_SECONDS = 30 * 24 * 60 * 60;

app.use(express.json({ limit: '1mb' }));
app.use(express.static(path.join(__dirname, 'frontend')));

// ---------------------- Caching ----------------------------------------- //

const geojsonCache = new Map<string, { body: string; at: number }>();
const GEOJSON_TTL_MS = 5 * 60 * 1000;

function sendCachedJson(res: Response, key: string, build: () => unknown) {
    const hit = geojsonCache.get(key);
    const now = Date.now();
    if (hit && now - hit.at < GEOJSON_TTL_MS) {
        res.type('application/json').send(hit.body);
        return;
    }
    const body = JSON.stringify(build());
    geojsonCache.set(key, { body, at: now });
    res.type('application/json').send(body);
}

function invalidateBiodiversityCache() {
    for (const k of geojsonCache.keys()) {
        if (k.startsWith('muni-bio:')) geojsonCache.delete(k);
    }
}

// ---------------------- Helpers ----------------------------------------- //

function parseRegion(req: Request, res: Response): number | null {
    const region = parseInt(req.params.region, 10);
    if (isNaN(region)) {
        res.status(400).json({ error: 'Invalid region code' });
        return null;
    }
    return region;
}

function parsePsgc(raw: string): number | null {
    const n = parseInt(raw, 10);
    return isNaN(n) ? null : n;
}

function normalizeStringList(value: unknown): string[] {
    if (Array.isArray(value)) {
        return value
            .map((item) => String(item ?? '').trim())
            .filter(Boolean);
    }
    if (typeof value === 'string') {
        const trimmed = value.trim();
        return trimmed ? [trimmed] : [];
    }
    return [];
}

function normalizeSpeciesIds(body: Record<string, unknown>): number[] {
    const raw = Array.isArray(body.species_ids) ? body.species_ids : [body.species_id];
    return Array.from(
        new Set(
            raw
                .map((value) => parseInt(String(value ?? ''), 10))
                .filter((value) => !isNaN(value))
        )
    );
}

// ---------------------- Cookie signing ---------------------------------- //

function sign(value: string): string {
    return crypto
        .createHmac('sha256', COOKIE_SECRET)
        .update(value)
        .digest('base64url');
}

function encodeAuthCookie(username: string): string {
    const u = Buffer.from(username, 'utf-8').toString('base64url');
    return `${u}.${sign(u)}`;
}

function decodeAuthCookie(raw: string): string | null {
    const dot = raw.indexOf('.');
    if (dot <= 0) return null;
    const u = raw.slice(0, dot);
    const mac = raw.slice(dot + 1);
    const expected = sign(u);
    if (mac.length !== expected.length) return null;
    if (!crypto.timingSafeEqual(Buffer.from(mac), Buffer.from(expected))) return null;
    try {
        return Buffer.from(u, 'base64url').toString('utf-8');
    } catch {
        return null;
    }
}

function parseCookies(header: string | undefined): Record<string, string> {
    const out: Record<string, string> = {};
    if (!header) return out;
    for (const part of header.split(';')) {
        const eq = part.indexOf('=');
        if (eq === -1) continue;
        const k = part.slice(0, eq).trim();
        const v = part.slice(eq + 1).trim();
        if (k) out[k] = decodeURIComponent(v);
    }
    return out;
}

function setAuthCookie(res: Response, username: string) {
    res.cookie(COOKIE_NAME, encodeAuthCookie(username), {
        httpOnly: true,
        sameSite: 'lax',
        maxAge: COOKIE_MAX_AGE_SECONDS * 1000,
        path: '/',
    });
}

function clearAuthCookie(res: Response) {
    res.clearCookie(COOKIE_NAME, { path: '/' });
}

function roleFor(username: string): PublicUser['role'] {
    return ADMIN_USERNAMES.has(username) ? 'admin' : 'contributor';
}

// ---------------------- Auth middleware --------------------------------- //

type AuthedRequest = Request & { user?: PublicUser };

function loadUser(req: AuthedRequest, _res: Response, next: NextFunction) {
    const cookies = parseCookies(req.get('cookie'));
    const raw = cookies[COOKIE_NAME];
    if (raw) {
        const username = decodeAuthCookie(raw);
        if (username && userExists(db, username)) {
            req.user = { username, role: roleFor(username) };
        }
    }
    next();
}

function requireAuth(req: AuthedRequest, res: Response, next: NextFunction) {
    if (!req.user) {
        res.status(401).json({ error: 'Login required' });
        return;
    }
    next();
}

function requireAdmin(req: AuthedRequest, res: Response, next: NextFunction) {
    if (!req.user) {
        res.status(401).json({ error: 'Login required' });
        return;
    }
    if (req.user.role !== 'admin') {
        res.status(403).json({ error: 'Admin role required' });
        return;
    }
    next();
}

app.use(loadUser);

function handleAuthError(err: unknown, res: Response) {
    if (err instanceof AuthError) {
        const status =
            err.code === 'conflict' ? 409 :
            err.code === 'invalid' ? 400 :
            err.code === 'invalid_credentials' ? 401 : 500;
        return res.status(status).json({ error: err.message });
    }
    console.error(err);
    res.status(500).json({ error: 'Internal error' });
}

function handleSubmissionError(err: unknown, res: Response) {
    if (err instanceof SubmissionError) {
        const status =
            err.code === 'conflict' ? 409 :
            err.code === 'not_found' ? 404 :
            err.code === 'invalid' ? 400 : 500;
        return res.status(status).json({ error: err.message });
    }
    console.error(err);
    res.status(500).json({ error: 'Internal error' });
}

// ---------------------- Auth endpoints ---------------------------------- //

app.post('/api/auth/register', async (req, res) => {
    try {
        const { username, password } = req.body ?? {};
        if (typeof username !== 'string' || typeof password !== 'string') {
            return res.status(400).json({ error: 'username and password required' });
        }
        const user = await registerUser(db, username.trim(), password);
        setAuthCookie(res, user.username);
        res.status(201).json({ ...user, role: roleFor(user.username) });
    } catch (err) {
        handleAuthError(err, res);
    }
});

app.post('/api/auth/login', async (req, res) => {
    try {
        const { username, password } = req.body ?? {};
        if (typeof username !== 'string' || typeof password !== 'string') {
            return res.status(400).json({ error: 'username and password required' });
        }
        const uname = username.trim();
        const ok = await verifyLogin(db, uname, password);
        if (!ok) return res.status(401).json({ error: 'Invalid username or password' });
        setAuthCookie(res, uname);
        res.json({ username: uname, role: roleFor(uname) });
    } catch (err) {
        handleAuthError(err, res);
    }
});

app.post('/api/auth/logout', (_req, res) => {
    clearAuthCookie(res);
    res.status(204).end();
});

app.get('/api/auth/me', (req: AuthedRequest, res) => {
    if (!req.user) return res.status(401).json({ error: 'Not logged in' });
    res.json(req.user);
});

// ---------------------- Geographic GeoJSON ------------------------------ //

app.get('/api/regions/:region/municipalities', (req, res) => {
    try {
        const region = parseRegion(req, res);
        if (region === null) return;
        sendCachedJson(res, `muni:${region}`, () => getMunicipalitiesByRegion(db, region));
    } catch (err) {
        console.error(err);
        res.status(500).json({ error: 'Failed to fetch municipalities' });
    }
});

app.get('/api/regions/:region/municipalities/biodiversity', (req, res) => {
    try {
        const region = parseRegion(req, res);
        if (region === null) return;
        sendCachedJson(res, `muni-bio:${region}`, () =>
            getMunicipalitiesByRegionWithBiodiversity(db, region)
        );
    } catch (err) {
        console.error(err);
        res.status(500).json({ error: 'Failed to fetch biodiversity map' });
    }
});

app.get('/api/regions/:region/provinces', (req, res) => {
    try {
        const region = parseRegion(req, res);
        if (region === null) return;
        sendCachedJson(res, `prov:${region}`, () => getProvincesByRegion(db, region));
    } catch (err) {
        console.error(err);
        res.status(500).json({ error: 'Failed to fetch provinces' });
    }
});

// ---------------------- Biodiversity reads ------------------------------ //

app.get('/api/municipalities/:id/species', (req, res) => {
    try {
        const id = parsePsgc(req.params.id);
        if (id === null) return res.status(400).json({ error: 'Invalid municipality id' });
        res.json(getSpeciesByMunicipality(db, id));
    } catch (err) {
        console.error(err);
        res.status(500).json({ error: 'Failed to fetch species for municipality' });
    }
});

app.get('/api/species', (req, res) => {
    try {
        const search = typeof req.query.search === 'string' ? req.query.search : undefined;
        const genus = typeof req.query.genus === 'string' ? req.query.genus : undefined;
        const family = typeof req.query.family === 'string' ? req.query.family : undefined;
        const limit = parseInt(String(req.query.limit ?? ''), 10) || undefined;
        const offset = parseInt(String(req.query.offset ?? ''), 10) || undefined;
        res.json(getAllSpecies(db, { search, genus, family, limit, offset }));
    } catch (err) {
        console.error(err);
        res.status(500).json({ error: 'Failed to fetch species' });
    }
});

app.get('/api/species/genera', (_req, res) => {
    try { res.json(getGeneraList(db)); }
    catch (err) { console.error(err); res.status(500).json({ error: 'Failed to fetch genera' }); }
});

app.get('/api/species/families', (_req, res) => {
    try { res.json(getFamiliesList(db)); }
    catch (err) { console.error(err); res.status(500).json({ error: 'Failed to fetch families' }); }
});

app.get('/api/species/search/approved', (req, res) => {
    try {
        const query = typeof req.query.q === 'string' ? req.query.q : undefined;
        const limit = parseInt(String(req.query.limit ?? ''), 10) || undefined;
        const offset = parseInt(String(req.query.offset ?? ''), 10) || undefined;
        res.json(searchApprovedSpecies(db, { query, limit, offset }));
    } catch (err) {
        console.error(err);
        res.status(500).json({ error: 'Failed to search species' });
    }
});

app.get('/api/species/:id', (req, res) => {
    try {
        const id = parseInt(req.params.id, 10);
        if (isNaN(id)) return res.status(400).json({ error: 'Invalid species id' });
        const species = getSpeciesById(db, id);
        if (!species) return res.status(404).json({ error: 'Species not found' });
        res.json({ ...species, municipalities: getMunicipalitiesForSpecies(db, id) });
    } catch (err) {
        console.error(err);
        res.status(500).json({ error: 'Failed to fetch species' });
    }
});

app.get('/api/species/:id/recipes', (req, res) => {
    try {
        const id = parseInt(req.params.id, 10);
        if (isNaN(id)) return res.status(400).json({ error: 'Invalid species id' });
        const limit = parseInt(String(req.query.limit ?? ''), 10) || undefined;
        const offset = parseInt(String(req.query.offset ?? ''), 10) || undefined;
        res.json(getRecipesBySpecies(db, { id, limit, offset }));
    } catch (err) {
        console.error(err);
        res.status(500).json({ error: 'Failed to fetch species' });
    }
});

app.post('/api/aggregate', (req, res) => {
    try {
        const ids = Array.isArray(req.body?.municipalities) ? req.body.municipalities : [];
        const parsed = ids
            .map((v: unknown) => parseInt(String(v), 10))
            .filter((v: number) => !isNaN(v));
        if (parsed.length === 0) {
            return res.status(400).json({ error: 'Body must include non-empty "municipalities" array' });
        }
        res.json(getAggregateForMunicipalities(db, parsed));
    } catch (err) {
        console.error(err);
        res.status(500).json({ error: 'Failed to aggregate municipalities' });
    }
});

// ---------------------- Contributor submissions ------------------------- //

app.post('/api/species', requireAuth, (req: AuthedRequest, res) => {
    try {
        const {
            scientific_name,
            local_name,
            local_names,
            genus,
            family,
            documented_use,
            plant_description,
            propagation,
            culinary_uses,
            description,
            image_url,
            image_attribution,
        } = req.body ?? {};
        if (typeof scientific_name !== 'string' || !scientific_name.trim() ||
            typeof genus !== 'string' || !genus.trim() ||
            typeof family !== 'string' || !family.trim()) {
            return res.status(400).json({ error: 'scientific_name, genus, family are required strings' });
        }

        // reuse or create species (API now handles duplicates instead of submitSpecies())
        const existing = db
            .query<{ id: number }, { $sn: string }>(
                `SELECT id FROM species WHERE scientific_name = $sn`
            )
            .get({ $sn: scientific_name.trim() });

        let speciesId: number;
        if(existing) {
            speciesId = existing.id;
        } else {
            const row = submitSpecies(db, req.user!.username, {
                scientific_name: scientific_name.trim(),
                local_name: typeof local_name === 'string' ? local_name.trim() : null,
                local_names: Array.isArray(local_names) ? local_names : undefined,
                genus: genus.trim(),
                family: family.trim(),
                documented_use: typeof documented_use === 'string' ? documented_use : null,
                plant_description: typeof plant_description === 'string' ? plant_description : null,
                propagation: typeof propagation === 'string' ? propagation : null,
                culinary_uses:
                    typeof culinary_uses === 'string'
                        ? culinary_uses
                        : typeof documented_use === 'string'
                            ? documented_use
                            : null,
                description: typeof description === 'string' ? description : null,
                image_url: typeof image_url === 'string' ? image_url.trim() : null,
                image_attribution: typeof image_attribution === 'string' ? image_attribution.trim() : null,
            });
            speciesId = row.id;
        }

        res.status(201).json({id: speciesId});

    } catch (err) {
        handleSubmissionError(err, res);
    }
});

app.post('/api/occurrences', requireAuth, (req: AuthedRequest, res) => {
    try {
        const species_id = parseInt(String(req.body?.species_id ?? ''), 10);
        const municipality_id = parseInt(String(req.body?.municipality_id ?? ''), 10);
        if (isNaN(species_id) || isNaN(municipality_id)) {
            return res.status(400).json({ error: 'species_id and municipality_id are required numbers' });
        }
        const row = submitOccurrence(db, req.user!.username, species_id, municipality_id);
        res.status(201).json(row);
    } catch (err) {
        handleSubmissionError(err, res);
    }
});

app.post('/api/recipes', requireAuth, (req: AuthedRequest, res) => {
    try {
        const title = String(req.body?.title ?? '').trim();
        const ingredients = normalizeStringList(req.body?.ingredients);
        const steps = normalizeStringList(req.body?.steps ?? req.body?.instructions);
        const creators = normalizeStringList(req.body?.creators);
        const imageUrl = String(req.body?.image_url ?? '').trim() || null;
        const imageCredit = String(req.body?.image_credit ?? '').trim() || null;
        const speciesIds = normalizeSpeciesIds(req.body ?? {});

        if (!title || ingredients.length === 0 || steps.length === 0 || speciesIds.length === 0) {
            return res.status(400).json({ error: "Recipe title, at least one herb, ingredient, and step are required" });
        }

        for (const speciesId of speciesIds) {
            const species = db
                .query<{ id: number }, { $id: number }>(`SELECT id FROM species WHERE id = $id`)
                .get({ $id: speciesId });
            if (!species) {
                return res.status(404).json({ error: "Herb not found. Please select existing herbs." });
            }
        }

        const recipe = db.prepare(`
            INSERT INTO recipes 
            (title, ingredients, instructions, image_url, image_credit, creators, status, submitted_by)
            VALUES (?, ?, ?, ?, ?, ?, 'pending', ?)
        `).run(
            title,
            JSON.stringify(ingredients),
            JSON.stringify(steps),
            imageUrl,
            imageCredit,
            creators.length > 0 ? JSON.stringify(creators) : null,
            req.user!.username
        );

        const recipeId = recipe.lastInsertRowid;

        const insertRecipeSpecies = db.prepare(`
            INSERT OR IGNORE INTO recipes_species (recipes_id, species_id)
            VALUES (?, ?)
        `);
        for (const speciesId of speciesIds) {
            insertRecipeSpecies.run(recipeId, speciesId);
        }

        const inserted = db.query(`
            SELECT * FROM recipes WHERE id = ?
        `).get(recipeId);

        return res.status(201).json(inserted);

    } catch (err) {
        handleSubmissionError(err, res);
    }
});

// ---------------------- Admin: approval queue --------------------------- //

app.get('/api/submissions', requireAdmin, (req, res) => {
    try {
        const type = String(req.query.type ?? '');
        if (type !== 'species' && type !== 'occurrence' && type !== 'recipe') {
            return res.status(400).json({ error: 'type must be "species", "occurrence", or "recipe"' });
        }
        const rawStatus = req.query.status;
        const status =
            rawStatus === 'pending' || rawStatus === 'approved' || rawStatus === 'rejected'
                ? (rawStatus as SubmissionStatus)
                : undefined;
        const limit = parseInt(String(req.query.limit ?? ''), 10) || undefined;
        const offset = parseInt(String(req.query.offset ?? ''), 10) || undefined;
        const items = listSubmissions(db, { type, status, limit, offset });
        // enrich occurences with species data
        if (type === 'occurrence') {
            const enriched = items.map((o: any) => {
                const location = db.query<{ name: string }, { $id: number }>(
                    `SELECT name
                         FROM features
                         WHERE id = $id`
                ).get({ $id: o.municipality_id });

                const species = db.query<{ id: number; scientific_name: string; local_name: string | null; genus: string; family: string }, { $id: number }>(
                    `SELECT id, scientific_name, local_name, genus, family
                         FROM species
                         WHERE id = $id`
                ).get({ $id: o.species_id });

                return {
                    ...o,
                    municipality: location?.name ?? null,
                    species: species ? attachLocalNames(db, [species])[0]! : null
                };
            });

            return res.json(enriched);
        }
        if (type === 'recipe') {
            const enriched = items.map((recipe: any) => {
                const species = db
                    .query<{ id: number; scientific_name: string; local_name: string | null; genus: string; family: string }, { $id: number }>(
                        `SELECT s.id, s.scientific_name, s.local_name, s.genus, s.family
                         FROM species s
                         JOIN recipes_species rs ON rs.species_id = s.id
                         WHERE rs.recipes_id = $id
                         ORDER BY s.scientific_name`
                    )
                    .all({ $id: recipe.id });

                return { ...recipe, species: attachLocalNames(db, species) };
            });

            return res.json(enriched);
        }
        res.json(items);
    } catch (err) {
        console.error(err);
        res.status(500).json({ error: 'Failed to list submissions' });
    }
});

function decideStatus(action: string): SubmissionStatus | null {
    if (action === 'approve') return 'approved';
    if (action === 'reject') return 'rejected';
    return null;
}

app.post('/api/submissions/species/:id/:action', requireAdmin, (req, res) => {
    try {
        const id = parseInt(req.params.id, 10);
        if (isNaN(id)) return res.status(400).json({ error: 'Invalid species id' });
        const status = decideStatus(req.params.action);
        if (!status) return res.status(400).json({ error: 'action must be approve or reject' });
        const row = setSpeciesStatus(db, id, status);
        invalidateBiodiversityCache();
        res.json(row);
    } catch (err) {
        handleSubmissionError(err, res);
    }
});

app.post('/api/submissions/occurrences/:id/:action', requireAdmin, (req, res) => {
    try {
        const id = parseInt(req.params.id, 10);
        if (isNaN(id)) return res.status(400).json({ error: 'Invalid occurrence id' });
        const status = decideStatus(req.params.action);
        if (!status) return res.status(400).json({ error: 'action must be approve or reject' });
        const row = setOccurrenceStatus(db, id, status);
        invalidateBiodiversityCache();
        res.json(row);
    } catch (err) {
        handleSubmissionError(err, res);
    }
});

app.post('/api/submissions/recipes/:id/:action', requireAdmin, (req, res) => {
    try {
        const id = parseInt(req.params.id, 10);
        if (isNaN(id)) return res.status(400).json({ error: 'Invalid recipe id' });
        const status = decideStatus(req.params.action);
        if (!status) return res.status(400).json({ error: 'action must be approve or reject' });
        const row = setRecipeStatus(db, id, status);
        res.json(row);
    } catch (err) {
        handleSubmissionError(err, res);
    }
});

app.delete('/api/submissions/species/:id', requireAdmin, (req, res) => {
    try {
        const id = parseInt(req.params.id, 10);
        if (isNaN(id)) return res.status(400).json({ error: 'Invalid species id' });
        const row = deleteSpeciesSubmission(db, id);
        invalidateBiodiversityCache();
        res.json(row);
    } catch (err) {
        handleSubmissionError(err, res);
    }
});

app.delete('/api/submissions/occurrences/:id', requireAdmin, (req, res) => {
    try {
        const id = parseInt(req.params.id, 10);
        if (isNaN(id)) return res.status(400).json({ error: 'Invalid occurrence id' });
        const row = deleteOccurrenceSubmission(db, id);
        invalidateBiodiversityCache();
        res.json(row);
    } catch (err) {
        handleSubmissionError(err, res);
    }
});

app.delete('/api/submissions/recipes/:id', requireAdmin, (req, res) => {
    try {
        const id = parseInt(req.params.id, 10);
        if (isNaN(id)) return res.status(400).json({ error: 'Invalid recipe id' });
        const row = deleteRecipeSubmission(db, id);
        res.json(row);
    } catch (err) {
        handleSubmissionError(err, res);
    }
});

app.patch('/api/submissions/species/:id', requireAdmin, (req, res) => {
    try {
        const id = parseInt(req.params.id, 10);
        if (isNaN(id)) return res.status(400).json({ error: 'Invalid species id' });

        const body = req.body ?? {};
        const payload = {
            scientific_name: typeof body.scientific_name === 'string' ? body.scientific_name.trim() : undefined,
            local_name: typeof body.local_name === 'string' ? body.local_name.trim() : body.local_name === null ? null : undefined,
            local_names: Array.isArray(body.local_names) ? body.local_names : body.local_names === null ? null : undefined,
            genus: typeof body.genus === 'string' ? body.genus.trim() : undefined,
            family: typeof body.family === 'string' ? body.family.trim() : undefined,
            documented_use: typeof body.documented_use === 'string' ? body.documented_use : body.documented_use === null ? null : undefined,
            plant_description:
                typeof body.plant_description === 'string'
                    ? body.plant_description
                    : body.plant_description === null
                        ? null
                        : undefined,
            propagation:
                typeof body.propagation === 'string'
                    ? body.propagation
                    : body.propagation === null
                        ? null
                        : undefined,
            culinary_uses:
                typeof body.culinary_uses === 'string'
                    ? body.culinary_uses
                    : body.culinary_uses === null
                        ? null
                        : undefined,
            description: typeof body.description === 'string' ? body.description : body.description === null ? null : undefined,
            image_url: typeof body.image_url === 'string' ? body.image_url.trim() : body.image_url === null ? null : undefined,
            image_attribution:
                typeof body.image_attribution === 'string'
                    ? body.image_attribution.trim()
                    : body.image_attribution === null
                        ? null
                        : undefined,
        };

        if (Object.values(payload).every((v) => v === undefined)) {
            return res.status(400).json({ error: 'At least one updatable field is required' });
        }

        const row = updateSpeciesSubmission(db, id, payload);
        invalidateBiodiversityCache();
        res.json(row);
    } catch (err) {
        handleSubmissionError(err, res);
    }
});

app.patch('/api/submissions/occurrences/:id', requireAdmin, (req, res) => {
    try {
        const id = parseInt(req.params.id, 10);
        if (isNaN(id)) return res.status(400).json({ error: 'Invalid occurrence id' });

        const rawSpeciesId = req.body?.species_id;
        const rawMunicipalityId = req.body?.municipality_id;

        const payload = {
            species_id: rawSpeciesId !== undefined ? parseInt(String(rawSpeciesId), 10) : undefined,
            municipality_id:
                rawMunicipalityId !== undefined
                    ? parseInt(String(rawMunicipalityId), 10)
                    : undefined,
        };

        if (payload.species_id !== undefined && isNaN(payload.species_id)) {
            return res.status(400).json({ error: 'species_id must be a number' });
        }
        if (payload.municipality_id !== undefined && isNaN(payload.municipality_id)) {
            return res.status(400).json({ error: 'municipality_id must be a number' });
        }
        if (payload.species_id === undefined && payload.municipality_id === undefined) {
            return res.status(400).json({ error: 'species_id or municipality_id is required' });
        }

        const row = updateOccurrenceSubmission(db, id, payload);
        invalidateBiodiversityCache();
        res.json(row);
    } catch (err) {
        handleSubmissionError(err, res);
    }
});

app.listen(port, () => {
    console.log(`Server is running at http://localhost:${port}`);
});
