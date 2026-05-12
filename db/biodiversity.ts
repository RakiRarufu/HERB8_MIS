import { Database } from "bun:sqlite";

export type SubmissionStatus = "pending" | "approved" | "rejected";

export type SpeciesRow = {
    id: number;
    scientific_name: string;
    local_name: string | null;
    local_names?: string[];
    genus: string;
    family: string;
    documented_use: string | null;
    plant_description: string | null;
    propagation: string | null;
    culinary_uses: string | null;
    description: string | null;
    image_url: string | null;
    image_attribution: string | null;
    status: SubmissionStatus;
    submitted_at: string;
    submitted_by: string | null;
};

type LocalNameInput = {
    name?: unknown;
    local_name?: unknown;
    language?: unknown;
};

export type OccurrenceRow = {
    id: number;
    species_id: number;
    municipality_id: number;
    status: SubmissionStatus;
    submitted_at: string;
    submitted_by: string | null;
};

export type RecipesRow = {
    id: number;
    title: string;
    ingredients: string;
    instructions: string;
    image_url: string | null;
    image_credit: string | null;
    creators: string | null;
    status: SubmissionStatus;
    submitted_at: string;
    submitted_by: string | null;
};

export type RecipeSpeciesSummary = Pick<
    SpeciesRow,
    "id" | "scientific_name" | "local_name" | "genus" | "family"
>;

export type RecipeWithSpecies = RecipesRow & {
    species: RecipeSpeciesSummary[];
};

export type SpeciesWithCount = SpeciesRow & { occurrence_count: number };

export type GenusSummary = {
    genus: string;
    family: string;
    species_count: number;
    occurrence_count: number;
};

function hasColumn(db: Database, table: string, column: string): boolean {
    const rows = db
        .query<{ name: string }, Record<string, never>>(
            `PRAGMA table_info(${table})`
        )
        .all({});
    return rows.some((r) => r.name === column);
}

export function normalizeLocalNames(value: unknown): string[] {
    return normalizeLocalNameEntries(value).map((entry) => entry.name);
}

function normalizeLocalNameEntries(value: unknown): { name: string; language: string | null }[] {
    const raw = Array.isArray(value) ? value : typeof value === "string" ? value.split(",") : [];
    const seen = new Set<string>();
    const entries: { name: string; language: string | null }[] = [];

    for (const item of raw) {
        const input = item as LocalNameInput;
        const nameValue =
            item && typeof item === "object" && !Array.isArray(item)
                ? input.name ?? input.local_name
                : item;
        const name = String(nameValue ?? "").trim();
        if (!name) continue;
        const key = name.toLocaleLowerCase();
        if (seen.has(key)) continue;
        seen.add(key);

        const languageValue =
            item && typeof item === "object" && !Array.isArray(item)
                ? String(input.language ?? "").trim().toLowerCase()
                : "";
        entries.push({
            name,
            language: languageValue || null,
        });
    }

    return entries;
}

function loadLocalNamesForSpecies(db: Database, speciesIds: number[]): Map<number, string[]> {
    const ids = Array.from(new Set(speciesIds.filter((id) => Number.isFinite(id))));
    const result = new Map<number, string[]>();
    if (ids.length === 0) return result;

    const placeholders = ids.map((_, i) => `$id${i}`).join(", ");
    const params: Record<string, number> = {};
    ids.forEach((id, i) => (params[`$id${i}`] = id));

    const rows = db
        .query<{ species_id: number; name: string }, typeof params>(
            `SELECT species_id, name
             FROM species_local_names
             WHERE species_id IN (${placeholders})
             ORDER BY species_id, is_primary DESC, sort_order, name`
        )
        .all(params);

    for (const row of rows) {
        const names = result.get(row.species_id) ?? [];
        names.push(row.name);
        result.set(row.species_id, names);
    }

    return result;
}

export function attachLocalNames<T extends { id: number; local_name: string | null }>(
    db: Database,
    rows: T[]
): (T & { local_names: string[] })[] {
    const bySpecies = loadLocalNamesForSpecies(db, rows.map((row) => row.id));
    return rows.map((row) => {
        const localNames = bySpecies.get(row.id) ?? normalizeLocalNames(row.local_name);
        return {
            ...row,
            local_name: localNames[0] ?? null,
            local_names: localNames,
        };
    });
}

export function setSpeciesLocalNames(db: Database, speciesId: number, namesInput: unknown) {
    const entries = normalizeLocalNameEntries(namesInput);
    db.prepare(`DELETE FROM species_local_names WHERE species_id = $id`).run({ $id: speciesId });

    const insert = db.prepare(
        `INSERT INTO species_local_names (species_id, name, language, sort_order, is_primary)
         VALUES ($id, $name, $language, $order, $primary)`
    );
    entries.forEach((entry, index) => {
        insert.run({
            $id: speciesId,
            $name: entry.name,
            $language: entry.language,
            $order: index,
            $primary: index === 0 ? 1 : 0,
        });
    });

    db.prepare(`UPDATE species SET local_name = $name WHERE id = $id`).run({
        $id: speciesId,
        $name: entries[0]?.name ?? null,
    });
}

export function addSpeciesLocalName(db: Database, speciesId: number, nameInput: unknown) {
    const [entry] = normalizeLocalNameEntries([nameInput]);
    if (!entry) return;

    const existing = db
        .query<{ count: number; max_order: number | null }, { $id: number }>(
            `SELECT COUNT(*) AS count, MAX(sort_order) AS max_order
             FROM species_local_names
             WHERE species_id = $id`
        )
        .get({ $id: speciesId });
    const isPrimary = (existing?.count ?? 0) === 0;

    db.prepare(
        `INSERT OR IGNORE INTO species_local_names (species_id, name, language, sort_order, is_primary)
         VALUES ($id, $name, $language, $order, $primary)`
    ).run({
        $id: speciesId,
        $name: entry.name,
        $language: entry.language,
        $order: (existing?.max_order ?? -1) + 1,
        $primary: isPrimary ? 1 : 0,
    });

    if (isPrimary) {
        db.prepare(`UPDATE species SET local_name = $name WHERE id = $id`).run({
            $id: speciesId,
            $name: entry.name,
        });
    }
}

export function createBiodiversityTables(db: Database) {
    db.run(`
        CREATE TABLE IF NOT EXISTS species (
            id              INTEGER PRIMARY KEY AUTOINCREMENT,
            scientific_name TEXT    NOT NULL UNIQUE,
            local_name      TEXT,
            genus           TEXT    NOT NULL,
            family          TEXT    NOT NULL,
            documented_use  TEXT,
            plant_description TEXT,
            propagation     TEXT,
            culinary_uses   TEXT,
            description     TEXT,
            status          TEXT    NOT NULL DEFAULT 'pending'
                                    CHECK (status IN ('pending', 'approved', 'rejected')),
            submitted_at    TEXT    NOT NULL DEFAULT CURRENT_TIMESTAMP,
            submitted_by    TEXT
        );
    `);

    db.run(`
        CREATE TABLE IF NOT EXISTS species_occurrences (
            id              INTEGER PRIMARY KEY AUTOINCREMENT,
            species_id      INTEGER NOT NULL REFERENCES species (id) ON DELETE CASCADE,
            municipality_id INT8    NOT NULL,
            status          TEXT    NOT NULL DEFAULT 'pending'
                                    CHECK (status IN ('pending', 'approved', 'rejected')),
            submitted_at    TEXT    NOT NULL DEFAULT CURRENT_TIMESTAMP,
            submitted_by    TEXT,
            UNIQUE (species_id, municipality_id)
        );
    `);

    db.run(`
        CREATE TABLE IF NOT EXISTS recipes (
            id              INTEGER PRIMARY KEY AUTOINCREMENT,
            title           TEXT NOT NULL,
            ingredients     TEXT NOT NULL,
            instructions    TEXT NOT NULL,
            image_url       TEXT,
            image_credit    TEXT,
            creators        TEXT,
            status          TEXT    NOT NULL DEFAULT 'pending'
                                    CHECK (status IN ('pending', 'approved', 'rejected')),
            submitted_at    TEXT    NOT NULL DEFAULT CURRENT_TIMESTAMP,
            submitted_by    TEXT
        );
    `);

    db.run(`
        CREATE TABLE IF NOT EXISTS recipes_species (
            recipes_id       INTEGER NOT NULL REFERENCES recipes (id) ON DELETE CASCADE,
            species_id       INTEGER NOT NULL REFERENCES species (id) ON DELETE CASCADE,
            PRIMARY KEY (recipes_id, species_id)
        );
    `);

    db.run(`
        CREATE TABLE IF NOT EXISTS species_local_names (
            id              INTEGER PRIMARY KEY AUTOINCREMENT,
            species_id      INTEGER NOT NULL REFERENCES species (id) ON DELETE CASCADE,
            name            TEXT    NOT NULL,
            language        TEXT,
            sort_order      INTEGER NOT NULL DEFAULT 0,
            is_primary      INTEGER NOT NULL DEFAULT 0 CHECK (is_primary IN (0, 1)),
            UNIQUE (species_id, name)
        );
    `);
    
    /*
    FOR DEBUGGING
    db.run(`
        DELETE from recipes;
    `);

    db.run(`
        DELETE from recipes_species;
    `);

    db.run(`
        INSERT INTO recipes (
            id,
            title,
            ingredients,
            instructions,
            status,
            submitted_by
        )
        VALUES (
            1,
            'Herbal Tea 1',
            'Mint leaves: 5g, hot water: 250ml, honey: 1 tbsp',
            'Boil water and steep mint leaves for 5 minutes.',
            'approved',
            'dev'
        );
    `);

    db.run(`
        INSERT INTO recipes_species (
            recipes_id,
            species_id
        )
        VALUES (1, 227);
    `);
    */

    // Migration for databases created before the submission columns existed:
    // add the new columns and mark all pre-existing rows as approved so the
    // already-imported Herbolario data stays visible.
    // SQLite forbids non-constant defaults on ALTER TABLE, so the migration
    // adds each column with a literal fallback then backfills via UPDATE.
    // Each column is guarded independently in case a previous run failed
    // partway through.
    for (const table of ["species", "species_occurrences", "recipes"] as const) {
        let backfillNeeded = false;
        if (!hasColumn(db, table, "status")) {
            db.run(`ALTER TABLE ${table} ADD COLUMN status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','approved','rejected'))`);
            backfillNeeded = true;
        }
        if (!hasColumn(db, table, "submitted_at")) {
            db.run(`ALTER TABLE ${table} ADD COLUMN submitted_at TEXT NOT NULL DEFAULT ''`);
            backfillNeeded = true;
        }
        if (!hasColumn(db, table, "submitted_by")) {
            db.run(`ALTER TABLE ${table} ADD COLUMN submitted_by TEXT`);
        }
        if (table === "species") {
            if (!hasColumn(db, table, "image_url")) {
                db.run(`ALTER TABLE ${table} ADD COLUMN image_url TEXT`);
            }
            if (!hasColumn(db, table, "image_attribution")) {
                db.run(`ALTER TABLE ${table} ADD COLUMN image_attribution TEXT`);
            }
            if (!hasColumn(db, table, "plant_description")) {
                db.run(`ALTER TABLE ${table} ADD COLUMN plant_description TEXT`);
            }
            if (!hasColumn(db, table, "propagation")) {
                db.run(`ALTER TABLE ${table} ADD COLUMN propagation TEXT`);
            }
            if (!hasColumn(db, table, "culinary_uses")) {
                db.run(`ALTER TABLE ${table} ADD COLUMN culinary_uses TEXT`);
                db.run(`
                    UPDATE species
                    SET culinary_uses = documented_use
                    WHERE (culinary_uses IS NULL OR culinary_uses = '')
                      AND documented_use IS NOT NULL
                      AND documented_use != ''
                `);
            }
        }
        if (table === "recipes") {
            if (!hasColumn(db, table, "image_url")) {
                db.run(`ALTER TABLE ${table} ADD COLUMN image_url TEXT`);
            }
            if (!hasColumn(db, table, "image_credit")) {
                db.run(`ALTER TABLE ${table} ADD COLUMN image_credit TEXT`);
            }
            if (!hasColumn(db, table, "creators")) {
                db.run(`ALTER TABLE ${table} ADD COLUMN creators TEXT`);
            }
        }
        // Legacy column from a prior auth iteration — drop if still present.
        if (hasColumn(db, table, "submitted_by_user_id")) {
            db.run(`ALTER TABLE ${table} DROP COLUMN submitted_by_user_id`);
        }
        if (backfillNeeded) {
            db.run(
                `UPDATE ${table}
                 SET status = 'approved',
                     submitted_at = CURRENT_TIMESTAMP
                 WHERE submitted_at = '' OR submitted_at IS NULL`
            );
        }
    }

    if (!hasColumn(db, "species_local_names", "language")) {
        db.run(`ALTER TABLE species_local_names ADD COLUMN language TEXT`);
    }

    db.run(`CREATE INDEX IF NOT EXISTS idx_species_genus     ON species (genus);`);
    db.run(`CREATE INDEX IF NOT EXISTS idx_species_family    ON species (family);`);
    db.run(`CREATE INDEX IF NOT EXISTS idx_species_status    ON species (status);`);
    db.run(`CREATE INDEX IF NOT EXISTS idx_species_local_names_species ON species_local_names (species_id);`);
    db.run(`CREATE INDEX IF NOT EXISTS idx_species_local_names_name ON species_local_names (name);`);
    db.run(`CREATE UNIQUE INDEX IF NOT EXISTS idx_species_local_names_primary ON species_local_names (species_id) WHERE is_primary = 1;`);
    db.run(`CREATE INDEX IF NOT EXISTS idx_occ_municipality  ON species_occurrences (municipality_id);`);
    db.run(`CREATE INDEX IF NOT EXISTS idx_occ_species       ON species_occurrences (species_id);`);
    db.run(`CREATE INDEX IF NOT EXISTS idx_occ_status        ON species_occurrences (status);`);
    
    db.run(`CREATE INDEX IF NOT EXISTS idx_recipes_title     ON recipes (title);`);
    db.run(`CREATE INDEX IF NOT EXISTS idx_recipes_ingredients  ON recipes (ingredients);`);
    db.run(`CREATE INDEX IF NOT EXISTS idx_recipes_instructions ON recipes (instructions);`);
    db.run(`CREATE INDEX IF NOT EXISTS idx_recipes_status ON recipes (status);`);

    const localNameRows = db
        .query<{ id: number; local_name: string | null }, Record<string, never>>(
            `SELECT id, local_name FROM species WHERE local_name IS NOT NULL AND local_name != ''`
        )
        .all({});
    const countLocalNames = db.query<{ count: number }, { $id: number }>(
        `SELECT COUNT(*) AS count FROM species_local_names WHERE species_id = $id`
    );
    for (const row of localNameRows) {
        if ((countLocalNames.get({ $id: row.id })?.count ?? 0) > 0) continue;
        const names = normalizeLocalNames(row.local_name);
        if (names.length > 0) setSpeciesLocalNames(db, row.id, names);
    }
}

export function getRecipesBySpecies(
    db: Database,
    opts?: { id?: number, limit?: number; offset?: number }
): RecipeWithSpecies[] {
    const clauses: string[] = [];
    const params: Record<string, string | number> = {};
    if (opts?.id) {
        clauses.push(`rs.species_id = $id`);
        params.$id = opts.id;
    }

    clauses.unshift(`r.status = 'approved'`);

    const where = `WHERE ${clauses.join(" AND ")}`;
    const limit = Math.max(1, Math.min(opts?.limit ?? 200, 1000));
    const offset = Math.max(0, opts?.offset ?? 0);

    const data = db
        .query<RecipesRow, typeof params>(
            `SELECT DISTINCT r.*
             FROM recipes r
             JOIN recipes_species rs ON r.id = rs.recipes_id
             ${where}
             ORDER BY r.title
             LIMIT ${limit} OFFSET ${offset}`
        )
        .all(params);

    const speciesForRecipe = db.query<RecipeSpeciesSummary, { $id: number }>(
        `SELECT s.id, s.scientific_name, s.local_name, s.genus, s.family
         FROM species s
         JOIN recipes_species rs ON rs.species_id = s.id
         WHERE rs.recipes_id = $id
         ORDER BY s.scientific_name`
    );

    return data.map((recipe) => ({
        ...recipe,
        species: attachLocalNames(db, speciesForRecipe.all({ $id: recipe.id })),
    }));
}


export function getAllSpecies(
    db: Database,
    opts?: { search?: string; genus?: string; family?: string; limit?: number; offset?: number }
): SpeciesWithCount[] {
    const clauses: string[] = [];
    const params: Record<string, string | number> = {};

    if (opts?.search) {
        clauses.push(
            `(s.scientific_name LIKE $search
              OR s.local_name   LIKE $search
              OR EXISTS (
                  SELECT 1 FROM species_local_names sln
                  WHERE sln.species_id = s.id AND sln.name LIKE $search
              )
              OR s.genus        LIKE $search
              OR s.family       LIKE $search
              OR s.plant_description LIKE $search
              OR s.propagation LIKE $search
              OR s.culinary_uses LIKE $search)`
        );
        params.$search = `%${opts.search}%`;
    }
    if (opts?.genus) {
        clauses.push(`s.genus = $genus`);
        params.$genus = opts.genus;
    }
    if (opts?.family) {
        clauses.push(`s.family = $family`);
        params.$family = opts.family;
    }

    clauses.unshift(`s.status = 'approved'`);
    const where = `WHERE ${clauses.join(" AND ")}`;
    const limit = Math.max(1, Math.min(opts?.limit ?? 200, 1000));
    const offset = Math.max(0, opts?.offset ?? 0);

    const rows = db
        .query<SpeciesWithCount, typeof params>(
            `SELECT s.*, COUNT(o.id) AS occurrence_count
             FROM species s
             LEFT JOIN species_occurrences o
                    ON o.species_id = s.id AND o.status = 'approved'
             ${where}
             GROUP BY s.id
             ORDER BY s.scientific_name
             LIMIT ${limit} OFFSET ${offset}`
        )
        .all(params);
    return attachLocalNames(db, rows);
}

export type SpeciesSearchResult = {
    id: number;
    scientific_name: string;
    local_name: string | null;
    local_names?: string[];
    genus: string;
    family: string;
    documented_use: string | null;
    plant_description: string | null;
    propagation: string | null;
    culinary_uses: string | null;
};

export function searchApprovedSpecies(
    db: Database,
    opts?: { query?: string; limit?: number; offset?: number }
): SpeciesSearchResult[] {
    const params: Record<string, string | number> = {};
    let where = `WHERE status = 'approved'`;

    if (opts?.query) {
        where += `
            AND (scientific_name LIKE $query
                 OR local_name LIKE $query
                 OR EXISTS (
                     SELECT 1 FROM species_local_names sln
                     WHERE sln.species_id = species.id AND sln.name LIKE $query
                 ))`;
        params.$query = `%${opts.query}%`;
    }

    const limit = Math.max(1, Math.min(opts?.limit ?? 10, 100));
    const offset = Math.max(0, opts?.offset ?? 0);

    const rows = db
        .query<SpeciesSearchResult, typeof params>(
            `SELECT id, scientific_name, local_name, genus, family, documented_use,
                    plant_description, propagation, culinary_uses
             FROM species
             ${where}
             ORDER BY scientific_name
             LIMIT ${limit} OFFSET ${offset}`
        )
        .all(params);
    return attachLocalNames(db, rows);
}

export function getSpeciesById(db: Database, id: number): SpeciesRow | null {
    const row =
        db
            .query<SpeciesRow, { $id: number }>(
                `SELECT * FROM species WHERE id = $id AND status = 'approved'`
            )
            .get({ $id: id }) ?? null;
    return row ? attachLocalNames(db, [row])[0]! : null;
}

export function getMunicipalitiesForSpecies(
    db: Database,
    speciesId: number
): { municipality_id: number; name: string }[] {
    return db
        .query<{ municipality_id: number; name: string }, { $sid: number }>(
            `SELECT o.municipality_id, f.name
             FROM species_occurrences o
             JOIN features f ON f.id = o.municipality_id
                             AND f.geo_level IN ('Mun', 'City')
             WHERE o.species_id = $sid
               AND o.status    = 'approved'
             ORDER BY f.name`
        )
        .all({ $sid: speciesId });
}

export function getSpeciesByMunicipality(
    db: Database,
    municipalityId: number
): SpeciesRow[] {
    const rows = db
        .query<SpeciesRow, { $mid: number }>(
            `SELECT s.*
             FROM species s
             JOIN species_occurrences o ON o.species_id = s.id
             WHERE o.municipality_id = $mid
               AND o.status          = 'approved'
               AND s.status          = 'approved'
             ORDER BY s.family, s.genus, s.scientific_name`
        )
        .all({ $mid: municipalityId });
    return attachLocalNames(db, rows);
}

export type AggregateResult = {
    municipality_ids: number[];
    species_count: number;
    species: SpeciesRow[];
    unique_species: SpeciesRow[];
    shared_with_surrounding: number;
    top_genera: GenusSummary[];
};

export function getAggregateForMunicipalities(
    db: Database,
    municipalityIds: number[]
): AggregateResult {
    if (municipalityIds.length === 0) {
        return {
            municipality_ids: [],
            species_count: 0,
            species: [],
            unique_species: [],
            shared_with_surrounding: 0,
            top_genera: [],
        };
    }

    const placeholders = municipalityIds.map((_, i) => `$m${i}`).join(", ");
    const params: Record<string, number> = {};
    municipalityIds.forEach((id, i) => (params[`$m${i}`] = id));

    const speciesInGroup = attachLocalNames(db, db
        .query<SpeciesRow, typeof params>(
            `SELECT DISTINCT s.*
             FROM species s
             JOIN species_occurrences o ON o.species_id = s.id
             WHERE o.municipality_id IN (${placeholders})
               AND s.status = 'approved'
               AND o.status = 'approved'
             ORDER BY s.family, s.genus, s.scientific_name`
        )
        .all(params));

    const uniqueToGroup = attachLocalNames(db, db
        .query<SpeciesRow, typeof params>(
            `SELECT DISTINCT s.*
             FROM species s
             JOIN species_occurrences o ON o.species_id = s.id
             WHERE o.municipality_id IN (${placeholders})
               AND s.status = 'approved'
               AND o.status = 'approved'
               AND NOT EXISTS (
                   SELECT 1
                   FROM species_occurrences o2
                   WHERE o2.species_id = s.id
                     AND o2.status     = 'approved'
                     AND o2.municipality_id NOT IN (${placeholders})
               )
             ORDER BY s.scientific_name`
        )
        .all(params));

    const topGenera = db
        .query<GenusSummary, typeof params>(
            `SELECT
                s.genus,
                s.family,
                COUNT(DISTINCT s.id) AS species_count,
                COUNT(o.id)          AS occurrence_count
             FROM species s
             JOIN species_occurrences o ON o.species_id = s.id
             WHERE o.municipality_id IN (${placeholders})
               AND s.status = 'approved'
               AND o.status = 'approved'
             GROUP BY s.genus, s.family
             ORDER BY species_count DESC, s.genus
             LIMIT 10`
        )
        .all(params);

    return {
        municipality_ids: municipalityIds,
        species_count: speciesInGroup.length,
        species: speciesInGroup,
        unique_species: uniqueToGroup,
        shared_with_surrounding: speciesInGroup.length - uniqueToGroup.length,
        top_genera: topGenera,
    };
}

export function getGeneraList(db: Database): { genus: string; count: number }[] {
    return db
        .query<{ genus: string; count: number }, Record<string, never>>(
            `SELECT genus, COUNT(*) AS count
             FROM species
             WHERE status = 'approved'
             GROUP BY genus
             ORDER BY genus`
        )
        .all({});
}

export function getFamiliesList(db: Database): { family: string; count: number }[] {
    return db
        .query<{ family: string; count: number }, Record<string, never>>(
            `SELECT family, COUNT(*) AS count
             FROM species
             WHERE status = 'approved'
             GROUP BY family
             ORDER BY family`
        )
        .all({});
}

// ---------------------- Submissions & approval --------------------------- //

export type SpeciesSubmission = {
    scientific_name: string;
    local_name?: string | null;
    local_names?: unknown[] | null;
    genus: string;
    family: string;
    documented_use?: string | null;
    plant_description?: string | null;
    propagation?: string | null;
    culinary_uses?: string | null;
    description?: string | null;
    image_url?: string | null;
    image_attribution?: string | null;
};

export class SubmissionError extends Error {
    constructor(public code: "conflict" | "not_found" | "invalid", message: string) {
        super(message);
    }
}

export function submitSpecies(
    db: Database,
    submittedBy: string,
    input: SpeciesSubmission
): SpeciesRow {

    const localNamesInput = input.local_names && input.local_names.length > 0 ? input.local_names : input.local_name;
    const localNames = normalizeLocalNames(localNamesInput);

    db.prepare(
        `INSERT INTO species
            (scientific_name, local_name, genus, family, documented_use,
             plant_description, propagation, culinary_uses, description,
             image_url, image_attribution,
             status, submitted_at, submitted_by)
         VALUES ($sn, $ln, $g, $f, $u, $pd, $prop, $cu, $d, $img, $imgAttr, 'pending', CURRENT_TIMESTAMP, $by)`
    ).run({
        $sn: input.scientific_name,
        $ln: localNames[0] ?? null,
        $g: input.genus,
        $f: input.family,
        $u: input.documented_use ?? null,
        $pd: input.plant_description ?? null,
        $prop: input.propagation ?? null,
        $cu: input.culinary_uses ?? null,
        $d: input.description ?? null,
        $img: input.image_url ?? null,
        $imgAttr: input.image_attribution ?? null,
        $by: submittedBy,
    });

    const row = db
        .query<SpeciesRow, { $sn: string }>(
            `SELECT * FROM species WHERE scientific_name = $sn`
        )
        .get({ $sn: input.scientific_name })!;
    setSpeciesLocalNames(db, row.id, localNamesInput);
    return attachLocalNames(db, [row])[0]!;
}

export function submitOccurrence(
    db: Database,
    submittedBy: string,
    speciesId: number,
    municipalityId: number
): OccurrenceRow {
    const species = db
        .query<{ id: number }, { $id: number }>(`SELECT id FROM species WHERE id = $id`)
        .get({ $id: speciesId });
    if (!species) {
        throw new SubmissionError("not_found", `Species ${speciesId} not found`);
    }

    const muni = db
        .query<{ id: number }, { $id: number }>(
            `SELECT id FROM features
             WHERE id = $id AND geo_level IN ('Mun', 'City')`
        )
        .get({ $id: municipalityId });
    if (!muni) {
        throw new SubmissionError("not_found", `Municipality ${municipalityId} not found`);
    }

    const dup = db
        .query<{ id: number; status: SubmissionStatus }, { $s: number; $m: number }>(
            `SELECT id, status FROM species_occurrences
             WHERE species_id = $s AND municipality_id = $m`
        )
        .get({ $s: speciesId, $m: municipalityId });
    if (dup) {
        throw new SubmissionError(
            "conflict",
            `Occurrence already exists (status: ${dup.status})`
        );
    }

    db.prepare(
        `INSERT INTO species_occurrences
            (species_id, municipality_id, status, submitted_at, submitted_by)
         VALUES ($s, $m, 'pending', CURRENT_TIMESTAMP, $by)`
    ).run({ $s: speciesId, $m: municipalityId, $by: submittedBy });

    return db
        .query<OccurrenceRow, { $s: number; $m: number }>(
            `SELECT * FROM species_occurrences
             WHERE species_id = $s AND municipality_id = $m`
        )
        .get({ $s: speciesId, $m: municipalityId })!;
}


export type SubmissionListFilter = {
    type: "species" | "occurrence" | "recipe";
    status?: SubmissionStatus;
    limit?: number;
    offset?: number;
};

export function listSubmissions(db: Database, filter: SubmissionListFilter) {
    const limit = Math.max(1, Math.min(filter.limit ?? 100, 500));
    const offset = Math.max(0, filter.offset ?? 0);
    const statusWhere = filter.status ? `WHERE status = $st` : "";
    const params: Record<string, string> = {};
    if (filter.status) params.$st = filter.status;

    if (filter.type === "species") {
        const rows = db
            .query<SpeciesRow, typeof params>(
                `SELECT * FROM species ${statusWhere}
                 ORDER BY submitted_at DESC
                 LIMIT ${limit} OFFSET ${offset}`
            )
            .all(params);
        return attachLocalNames(db, rows);
    }
    if (filter.type === "recipe") {
        return db
            .query<RecipesRow, typeof params>(
                `SELECT * FROM recipes ${statusWhere}
                 ORDER BY submitted_at DESC
                 LIMIT ${limit} OFFSET ${offset}`
            )
            .all(params);
    }
    return db
        .query<OccurrenceRow, typeof params>(
            `SELECT * FROM species_occurrences ${statusWhere}
             ORDER BY submitted_at DESC
             LIMIT ${limit} OFFSET ${offset}`
        )
        .all(params);
}

export function setSpeciesStatus(
    db: Database,
    id: number,
    status: SubmissionStatus
): SpeciesRow {
    const res = db
        .prepare(`UPDATE species SET status = $st WHERE id = $id`)
        .run({ $st: status, $id: id });
    if (res.changes === 0) {
        throw new SubmissionError("not_found", `Species ${id} not found`);
    }
    // Find linked occurrences
    const occurrences = db
        .query<{ id: number }, { $id: number }>(
            `
            SELECT id
            FROM species_occurrences
            WHERE species_id = $id
            `
        )
        .all({ $id: id });

    // Reuse existing occurrence updater
    for (const occ of occurrences) {
        setOccurrenceStatus(db, occ.id, status);
    }
    const row = db
        .query<SpeciesRow, { $id: number }>(`SELECT * FROM species WHERE id = $id`)
        .get({ $id: id })!;
    return attachLocalNames(db, [row])[0]!;
}

export function setOccurrenceStatus(
    db: Database,
    id: number,
    status: SubmissionStatus
): OccurrenceRow {
    if (status === "approved") {
        const speciesStatus = db
            .query<{ status: SubmissionStatus }, { $id: number }>(
                `SELECT s.status
                 FROM species_occurrences o
                 JOIN species s ON s.id = o.species_id
                 WHERE o.id = $id`
            )
            .get({ $id: id });

        if (!speciesStatus) {
            throw new SubmissionError("not_found", `Occurrence ${id} not found`);
        }

        if (speciesStatus.status !== "approved") {
            throw new SubmissionError(
                "invalid",
                "Cannot approve occurrence before approving its species"
            );
        }
    }

    const res = db
        .prepare(`UPDATE species_occurrences SET status = $st WHERE id = $id`)
        .run({ $st: status, $id: id });
    if (res.changes === 0) {
        throw new SubmissionError("not_found", `Occurrence ${id} not found`);
    }
    return db
        .query<OccurrenceRow, { $id: number }>(
            `SELECT * FROM species_occurrences WHERE id = $id`
        )
        .get({ $id: id })!;
}

export function setRecipeStatus(
    db: Database,
    id: number,
    status: SubmissionStatus
): RecipesRow {
    const existing = db
        .query<RecipesRow, { $id: number }>(`SELECT * FROM recipes WHERE id = $id`)
        .get({ $id: id });
    if (!existing) {
        throw new SubmissionError("not_found", `Recipe ${id} not found`);
    }

    if (status === "approved") {
        const unapprovedSpecies = db
            .query<{ id: number }, { $id: number }>(
                `SELECT s.id
                 FROM species s
                 JOIN recipes_species rs ON rs.species_id = s.id
                 WHERE rs.recipes_id = $id
                   AND s.status != 'approved'
                 LIMIT 1`
            )
            .get({ $id: id });
        if (unapprovedSpecies) {
            throw new SubmissionError(
                "invalid",
                "Cannot approve a recipe linked to unapproved herbs"
            );
        }
    }

    db.prepare(`UPDATE recipes SET status = $st WHERE id = $id`)
        .run({ $st: status, $id: id });

    return db
        .query<RecipesRow, { $id: number }>(`SELECT * FROM recipes WHERE id = $id`)
        .get({ $id: id })!;
}

export function deleteSpeciesSubmission(db: Database, id: number) {
    const existing = db
        .query<SpeciesRow, { $id: number }>(`SELECT * FROM species WHERE id = $id`)
        .get({ $id: id });
    if (!existing) {
        throw new SubmissionError("not_found", `Species ${id} not found`);
    }

    db.prepare(`DELETE FROM species WHERE id = $id`).run({ $id: id });
    return existing;
}

export function deleteOccurrenceSubmission(db: Database, id: number) {
    const existing = db
        .query<OccurrenceRow, { $id: number }>(
            `SELECT * FROM species_occurrences WHERE id = $id`
        )
        .get({ $id: id });
    if (!existing) {
        throw new SubmissionError("not_found", `Occurrence ${id} not found`);
    }

    db.prepare(`DELETE FROM species_occurrences WHERE id = $id`).run({ $id: id });
    return existing;
}

export function deleteRecipeSubmission(db: Database, id: number) {
    const existing = db
        .query<RecipesRow, { $id: number }>(`SELECT * FROM recipes WHERE id = $id`)
        .get({ $id: id });
    if (!existing) {
        throw new SubmissionError("not_found", `Recipe ${id} not found`);
    }

    db.prepare(`DELETE FROM recipes WHERE id = $id`).run({ $id: id });
    return existing;
}

export type SpeciesAdminUpdateInput = {
    scientific_name?: string;
    local_name?: string | null;
    local_names?: unknown[] | null;
    genus?: string;
    family?: string;
    documented_use?: string | null;
    plant_description?: string | null;
    propagation?: string | null;
    culinary_uses?: string | null;
    description?: string | null;
    image_url?: string | null;
    image_attribution?: string | null;
};

export function updateSpeciesSubmission(
    db: Database,
    id: number,
    input: SpeciesAdminUpdateInput
): SpeciesRow {
    const existing = db
        .query<SpeciesRow, { $id: number }>(`SELECT * FROM species WHERE id = $id`)
        .get({ $id: id });

    if (!existing) {
        throw new SubmissionError("not_found", `Species ${id} not found`);
    }

    const nextScientificName = input.scientific_name ?? existing.scientific_name;
    const nextGenus = input.genus ?? existing.genus;
    const nextFamily = input.family ?? existing.family;

    if (!nextScientificName.trim() || !nextGenus.trim() || !nextFamily.trim()) {
        throw new SubmissionError("invalid", "scientific_name, genus, family cannot be empty");
    }

    const duplicate = db
        .query<{ id: number }, { $sn: string; $id: number }>(
            `SELECT id FROM species WHERE scientific_name = $sn AND id != $id`
        )
        .get({ $sn: nextScientificName.trim(), $id: id });
    if (duplicate) {
        throw new SubmissionError("conflict", "scientific_name already exists");
    }

    const nextLocalNamesInput = input.local_names !== undefined
        ? input.local_names
        : input.local_name !== undefined
            ? input.local_name
            : loadLocalNamesForSpecies(db, [id]).get(id) ?? normalizeLocalNames(existing.local_name);
    const nextLocalNames = normalizeLocalNames(nextLocalNamesInput);

    db.prepare(
        `UPDATE species
         SET scientific_name = $sn,
             local_name = $ln,
             genus = $g,
             family = $f,
             documented_use = $u,
             plant_description = $pd,
             propagation = $prop,
             culinary_uses = $cu,
             description = $d,
             image_url = $img,
             image_attribution = $imgAttr
         WHERE id = $id`
    ).run({
        $id: id,
        $sn: nextScientificName.trim(),
        $ln: nextLocalNames[0] ?? null,
        $g: nextGenus.trim(),
        $f: nextFamily.trim(),
        $u: input.documented_use !== undefined ? input.documented_use : existing.documented_use,
        $pd:
            input.plant_description !== undefined
                ? input.plant_description
                : existing.plant_description,
        $prop: input.propagation !== undefined ? input.propagation : existing.propagation,
        $cu:
            input.culinary_uses !== undefined
                ? input.culinary_uses
                : existing.culinary_uses,
        $d: input.description !== undefined ? input.description : existing.description,
        $img: input.image_url !== undefined ? input.image_url : existing.image_url,
        $imgAttr:
            input.image_attribution !== undefined
                ? input.image_attribution
                : existing.image_attribution,
    });

    setSpeciesLocalNames(db, id, nextLocalNamesInput);

    const row = db
        .query<SpeciesRow, { $id: number }>(`SELECT * FROM species WHERE id = $id`)
        .get({ $id: id })!;
    return attachLocalNames(db, [row])[0]!;
}

export type OccurrenceAdminUpdateInput = {
    species_id?: number;
    municipality_id?: number;
};

export function updateOccurrenceSubmission(
    db: Database,
    id: number,
    input: OccurrenceAdminUpdateInput
): OccurrenceRow {
    const existing = db
        .query<OccurrenceRow, { $id: number }>(
            `SELECT * FROM species_occurrences WHERE id = $id`
        )
        .get({ $id: id });
    if (!existing) {
        throw new SubmissionError("not_found", `Occurrence ${id} not found`);
    }

    const nextSpeciesId = input.species_id ?? existing.species_id;
    const nextMunicipalityId = input.municipality_id ?? existing.municipality_id;

    const species = db
        .query<{ id: number; status: SubmissionStatus }, { $id: number }>(`SELECT id, status FROM species WHERE id = $id`)
        .get({ $id: nextSpeciesId });
    if (!species) {
        throw new SubmissionError("not_found", `Species ${nextSpeciesId} not found`);
    }

    if (existing.status === "approved" && species.status !== "approved") {
        throw new SubmissionError(
            "invalid",
            "Approved occurrences must stay linked to approved species"
        );
    }

    const muni = db
        .query<{ id: number }, { $id: number }>(
            `SELECT id FROM features WHERE id = $id AND geo_level IN ('Mun', 'City')`
        )
        .get({ $id: nextMunicipalityId });
    if (!muni) {
        throw new SubmissionError("not_found", `Municipality ${nextMunicipalityId} not found`);
    }

    const dup = db
        .query<{ id: number }, { $id: number; $s: number; $m: number }>(
            `SELECT id
             FROM species_occurrences
             WHERE species_id = $s AND municipality_id = $m AND id != $id`
        )
        .get({ $id: id, $s: nextSpeciesId, $m: nextMunicipalityId });
    if (dup) {
        throw new SubmissionError("conflict", "Occurrence with this species and municipality already exists");
    }

    db.prepare(
        `UPDATE species_occurrences
         SET species_id = $s,
             municipality_id = $m
         WHERE id = $id`
    ).run({ $id: id, $s: nextSpeciesId, $m: nextMunicipalityId });

    return db
        .query<OccurrenceRow, { $id: number }>(
            `SELECT * FROM species_occurrences WHERE id = $id`
        )
        .get({ $id: id })!;
}
