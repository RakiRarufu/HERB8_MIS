/**
 * Imports the Herbolario v.1 dataset (GBIF 22b97c7f-64d8-4f15-b558-fd695a2c3c2d)
 * into the species + species_occurrences tables, filtered to Region VIII by
 * point-in-polygon against municipality geometries already loaded in the DB.
 *
 * DOI: 10.15468/hj76g7
 * License: CC BY-NC 4.0 — attribute Tanalgo et al., University of Southern Mindanao.
 *
 * Usage:
 *   bun run ./scripts/import-herbolario.ts           # downloads + extracts if needed
 *   bun run ./scripts/import-herbolario.ts --dir DIR # use an already-extracted DwC-A directory
 */
import fs from "fs";
import path from "path";
import { Database } from "bun:sqlite";
import { addSpeciesLocalName, createBiodiversityTables } from "../db/biodiversity";

const ARCHIVE_URL = "https://ipt.pensoft.net/archive.do?r=herbolariodata";
const DEFAULT_DIR = path.join(__dirname, "..", "data", "herbolario");
const DB_PATH = path.join(__dirname, "..", "db.sqlite");
const REGION_CODE = 8;

// ------------------------- Archive acquisition --------------------------- //

function parseArgs(): { dir: string } {
    const args = process.argv.slice(2);
    const i = args.indexOf("--dir");
    return { dir: i >= 0 ? args[i + 1] : DEFAULT_DIR };
}

async function ensureArchive(dir: string): Promise<void> {
    const occ = path.join(dir, "occurrence.txt");
    if (fs.existsSync(occ)) {
        console.log(`Using existing archive at ${dir}`);
        return;
    }
    fs.mkdirSync(dir, { recursive: true });
    const zipPath = path.join(dir, "archive.zip");

    if (!fs.existsSync(zipPath)) {
        console.log(`Downloading ${ARCHIVE_URL} ...`);
        const res = await fetch(ARCHIVE_URL);
        if (!res.ok) throw new Error(`Download failed: HTTP ${res.status}`);
        const buf = new Uint8Array(await res.arrayBuffer());
        fs.writeFileSync(zipPath, buf);
        console.log(`Saved ${zipPath} (${(buf.length / 1024 / 1024).toFixed(1)} MB)`);
    }

    console.log(`Extracting into ${dir} ...`);
    const proc = Bun.spawnSync(["unzip", "-o", "-q", zipPath, "-d", dir]);
    if (proc.exitCode !== 0) {
        throw new Error(`unzip failed: ${proc.stderr?.toString?.() ?? ""}`);
    }

    if (!fs.existsSync(occ)) {
        throw new Error(`Extraction finished but ${occ} is missing`);
    }
}

// ------------------------- TSV record streaming -------------------------- //

type OccRecord = {
    scientificName: string;
    genus: string;
    family: string;
    vernacularName: string;
    decimalLatitude: number;
    decimalLongitude: number;
};

function parseHeader(line: string): Map<string, number> {
    const cols = line.split("\t");
    const idx = new Map<string, number>();
    cols.forEach((c, i) => idx.set(c.trim(), i));
    return idx;
}

function pick(row: string[], idx: Map<string, number>, ...names: string[]): string {
    for (const n of names) {
        const i = idx.get(n);
        if (i !== undefined && row[i] !== undefined && row[i] !== "") return row[i];
    }
    return "";
}

function* iterOccurrences(filePath: string): Generator<OccRecord> {
    const text = fs.readFileSync(filePath, "utf-8");
    const lines = text.split(/\r?\n/);
    if (lines.length === 0) return;
    const idx = parseHeader(lines[0]);

    for (let i = 1; i < lines.length; i++) {
        const line = lines[i];
        if (!line) continue;
        const row = line.split("\t");
        const lat = parseFloat(pick(row, idx, "decimalLatitude"));
        const lon = parseFloat(pick(row, idx, "decimalLongitude"));
        if (!Number.isFinite(lat) || !Number.isFinite(lon)) continue;

        const scientificName = pick(row, idx, "scientificName", "acceptedScientificName").trim();
        if (!scientificName) continue;

        yield {
            scientificName,
            genus: pick(row, idx, "genus").trim(),
            family: pick(row, idx, "family").trim(),
            vernacularName: pick(row, idx, "vernacularName").trim(),
            decimalLatitude: lat,
            decimalLongitude: lon,
        };
    }
}

// ------------------------- Point-in-polygon ------------------------------ //

type Ring = [number, number][];
type PolyRings = Ring[]; // [outer, hole1, hole2, ...]

type MuniIndex = {
    id: number;
    name: string;
    polygons: PolyRings[]; // multipolygon-flattened
    minX: number;
    minY: number;
    maxX: number;
    maxY: number;
};

function ringBbox(ring: Ring): [number, number, number, number] {
    let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
    for (const [x, y] of ring) {
        if (x < minX) minX = x;
        if (y < minY) minY = y;
        if (x > maxX) maxX = x;
        if (y > maxY) maxY = y;
    }
    return [minX, minY, maxX, maxY];
}

function pointInRing(px: number, py: number, ring: Ring): boolean {
    let inside = false;
    for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
        const [xi, yi] = ring[i];
        const [xj, yj] = ring[j];
        const intersect =
            yi > py !== yj > py &&
            px < ((xj - xi) * (py - yi)) / (yj - yi + 1e-18) + xi;
        if (intersect) inside = !inside;
    }
    return inside;
}

function pointInPolygonRings(px: number, py: number, rings: PolyRings): boolean {
    if (!pointInRing(px, py, rings[0])) return false;
    for (let i = 1; i < rings.length; i++) {
        if (pointInRing(px, py, rings[i])) return false; // inside a hole
    }
    return true;
}

function buildMuniIndex(db: Database): MuniIndex[] {
    const rows = db
        .query<
            { id: number; name: string; geometry_type: string; coordinates: string },
            { $r: number }
        >(
            `SELECT f.id, f.name, g.geometry_type, g.coordinates
             FROM features f
             JOIN geometries g ON g.feature_id = f.id
             WHERE f.geo_level IN ('Mun','City')
               AND f.id / 100000000 = $r`
        )
        .all({ $r: REGION_CODE });

    return rows.map((r) => {
        const coords = JSON.parse(r.coordinates);
        const polygons: PolyRings[] =
            r.geometry_type === "Polygon" ? [coords as PolyRings] : (coords as PolyRings[]);

        let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
        for (const poly of polygons) {
            const [a, b, c, d] = ringBbox(poly[0]);
            if (a < minX) minX = a;
            if (b < minY) minY = b;
            if (c > maxX) maxX = c;
            if (d > maxY) maxY = d;
        }

        return { id: r.id, name: r.name, polygons, minX, minY, maxX, maxY };
    });
}

function findMunicipality(
    lon: number,
    lat: number,
    index: MuniIndex[]
): MuniIndex | null {
    for (const m of index) {
        if (lon < m.minX || lon > m.maxX || lat < m.minY || lat > m.maxY) continue;
        for (const poly of m.polygons) {
            if (pointInPolygonRings(lon, lat, poly)) return m;
        }
    }
    return null;
}

// ------------------------------ Main ------------------------------------- //

async function main() {
    const { dir } = parseArgs();
    await ensureArchive(dir);

    const db = new Database(DB_PATH);
    createBiodiversityTables(db);

    console.log("Building Region VIII municipality index...");
    const muniIndex = buildMuniIndex(db);
    console.log(`Indexed ${muniIndex.length} municipalities.`);

    console.log("Wiping previous species + occurrences...");
    db.run("DELETE FROM species_occurrences");
    db.run("DELETE FROM species_local_names");
    db.run("DELETE FROM species");

    const insertSpecies = db.prepare(
        `INSERT OR IGNORE INTO species
            (scientific_name, local_name, genus, family, documented_use, description, status)
         VALUES ($sn, $ln, $g, $f, $u, $d, 'approved')`
    );
    const selectSpeciesId = db.prepare(
        `SELECT id FROM species WHERE scientific_name = $sn`
    );
    const insertOcc = db.prepare(
        `INSERT OR IGNORE INTO species_occurrences (species_id, municipality_id, status)
         VALUES ($s, $m, 'approved')`
    );

    const speciesCache = new Map<string, number>();
    let total = 0;
    let inRegion = 0;
    let matched = 0;
    let unmatched = 0;
    let skippedNoName = 0;

    const occFile = path.join(dir, "occurrence.txt");
    console.log(`Streaming ${occFile} ...`);

    db.transaction(() => {
        for (const rec of iterOccurrences(occFile)) {
            total++;
            if (!rec.genus || !rec.family) {
                skippedNoName++;
                continue;
            }

            const muni = findMunicipality(rec.decimalLongitude, rec.decimalLatitude, muniIndex);
            if (!muni) continue;
            inRegion++;

            let sid = speciesCache.get(rec.scientificName);
            if (sid === undefined) {
                insertSpecies.run({
                    $sn: rec.scientificName,
                    $ln: rec.vernacularName || null,
                    $g: rec.genus,
                    $f: rec.family,
                    $u: null,
                    $d: null,
                });
                const row = selectSpeciesId.get({ $sn: rec.scientificName }) as
                    | { id: number }
                    | undefined;
                if (!row) continue;
                sid = row.id;
                speciesCache.set(rec.scientificName, sid);
                if (rec.vernacularName) {
                    addSpeciesLocalName(db, sid, rec.vernacularName);
                }
            } else if (rec.vernacularName) {
                addSpeciesLocalName(db, sid, rec.vernacularName);
            }

            const before = insertOcc.run({ $s: sid, $m: muni.id }).changes;
            if (before > 0) matched++;
            else unmatched++;
        }
    })();

    const totals = db
        .query<
            { species: number; occ: number; muni: number },
            Record<string, never>
        >(
            `SELECT
                (SELECT COUNT(*) FROM species) AS species,
                (SELECT COUNT(*) FROM species_occurrences) AS occ,
                (SELECT COUNT(DISTINCT municipality_id) FROM species_occurrences) AS muni`
        )
        .get({});

    console.log("----- Import summary -----");
    console.log(`Records read:                 ${total}`);
    console.log(`Skipped (missing taxon info): ${skippedNoName}`);
    console.log(`Records inside Region VIII:   ${inRegion}`);
    console.log(`New occurrence rows inserted: ${matched}`);
    console.log(`Duplicate occurrences:        ${unmatched}`);
    console.log(`Species in DB:                ${totals?.species}`);
    console.log(`Occurrences in DB:            ${totals?.occ}`);
    console.log(`Municipalities with data:     ${totals?.muni} / ${muniIndex.length}`);

    db.close();
}

await main();
