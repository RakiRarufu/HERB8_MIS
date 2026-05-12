/**
 * Pulls additional GBIF occurrences for the species already in our `species`
 * table, restricted to Region VIII (Eastern Visayas). The Herbolario import
 * (10.15468/hj76g7) only contributes a handful of municipalities, so we
 * supplement it with the broader GBIF corpus — herbarium records, iNaturalist
 * research-grade observations, etc. — for the same 75 species.
 *
 *   1. species/match?name=<scientific>   -> usageKey (cache from vernacular import is reused)
 *   2. occurrence/search?taxonKey=<key>&country=PH&decimalLatitude=...&decimalLongitude=...
 *
 * Each occurrence is point-in-polygon-tested against the municipality
 * geometries already loaded in `features` + `geometries`, and inserted via
 * `INSERT OR IGNORE` so re-runs are idempotent (the UNIQUE (species_id,
 * municipality_id) constraint deduplicates).
 *
 * Usage:
 *   bun run ./scripts/import-gbif-region8.ts
 *   bun run ./scripts/import-gbif-region8.ts --force  # re-fetch even cached pages
 */
import fs from "fs";
import path from "path";
import { Database } from "bun:sqlite";

const DB_PATH = path.join(__dirname, "..", "db.sqlite");
const VERNACULAR_CACHE_DIR = path.join(__dirname, "..", "data", "vernacular-cache");
const OCC_CACHE_DIR = path.join(__dirname, "..", "data", "gbif-region8-cache");
const GBIF_BASE = "https://api.gbif.org/v1";
const REQUEST_DELAY_MS = 150;
const PAGE_LIMIT = 300;
const REGION_CODE = 8;

// Region VIII bounding box (covers Biliran, Leyte, Southern Leyte, Samar,
// Eastern Samar, Northern Samar). The point-in-polygon stage rejects anything
// that lands in the bbox but outside the actual municipalities.
const BBOX = { minLat: 9.5, maxLat: 13.0, minLon: 123.5, maxLon: 126.5 };

type GbifMatch = { usageKey?: number; speciesKey?: number };
type Occurrence = {
    scientificName?: string;
    decimalLatitude?: number;
    decimalLongitude?: number;
    basisOfRecord?: string;
    year?: number;
    datasetKey?: string;
};
type OccPage = {
    offset: number;
    limit: number;
    endOfRecords: boolean;
    count: number;
    results: Occurrence[];
};

function parseArgs(): { force: boolean } {
    return { force: process.argv.slice(2).includes("--force") };
}

function sleep(ms: number): Promise<void> {
    return new Promise((r) => setTimeout(r, ms));
}

function safeKey(name: string): string {
    return name.replace(/[^A-Za-z0-9]+/g, "_").slice(0, 120);
}

async function fetchJson<T>(url: string): Promise<T | null> {
    try {
        const res = await fetch(url, { headers: { accept: "application/json" } });
        if (!res.ok) {
            console.warn(`  HTTP ${res.status} ${url}`);
            return null;
        }
        return (await res.json()) as T;
    } catch (err) {
        console.warn(`  fetch failed: ${url}`, err);
        return null;
    }
}

async function getUsageKey(scientificName: string): Promise<number | null> {
    // Reuse the cache the vernacular-name import already populates.
    const reuse = path.join(VERNACULAR_CACHE_DIR, `match_${safeKey(scientificName)}.json`);
    if (fs.existsSync(reuse)) {
        const cached = JSON.parse(fs.readFileSync(reuse, "utf-8")) as GbifMatch | null;
        if (cached?.usageKey || cached?.speciesKey) return (cached.usageKey ?? cached.speciesKey)!;
    }
    const url = `${GBIF_BASE}/species/match?kingdom=Plantae&strict=false&name=${encodeURIComponent(scientificName)}`;
    const data = await fetchJson<GbifMatch>(url);
    await sleep(REQUEST_DELAY_MS);
    if (!data) return null;
    fs.mkdirSync(VERNACULAR_CACHE_DIR, { recursive: true });
    fs.writeFileSync(reuse, JSON.stringify(data));
    return data.usageKey ?? data.speciesKey ?? null;
}

async function fetchOccurrencesForTaxon(
    usageKey: number,
    force: boolean
): Promise<Occurrence[]> {
    const cachePath = path.join(OCC_CACHE_DIR, `${usageKey}.json`);
    if (!force && fs.existsSync(cachePath)) {
        return JSON.parse(fs.readFileSync(cachePath, "utf-8")) as Occurrence[];
    }
    const all: Occurrence[] = [];
    let offset = 0;
    while (true) {
        const url =
            `${GBIF_BASE}/occurrence/search?` +
            `taxonKey=${usageKey}` +
            `&country=PH` +
            `&hasCoordinate=true` +
            `&hasGeospatialIssue=false` +
            `&decimalLatitude=${BBOX.minLat},${BBOX.maxLat}` +
            `&decimalLongitude=${BBOX.minLon},${BBOX.maxLon}` +
            `&limit=${PAGE_LIMIT}&offset=${offset}`;
        const page = await fetchJson<OccPage>(url);
        if (!page) break;
        for (const r of page.results ?? []) {
            if (
                Number.isFinite(r.decimalLatitude) &&
                Number.isFinite(r.decimalLongitude)
            ) {
                all.push({
                    scientificName: r.scientificName,
                    decimalLatitude: r.decimalLatitude,
                    decimalLongitude: r.decimalLongitude,
                    basisOfRecord: r.basisOfRecord,
                    year: r.year,
                    datasetKey: r.datasetKey,
                });
            }
        }
        if (page.endOfRecords || (page.results?.length ?? 0) < PAGE_LIMIT) break;
        offset += PAGE_LIMIT;
        await sleep(REQUEST_DELAY_MS);
    }
    fs.writeFileSync(cachePath, JSON.stringify(all));
    return all;
}

// ---------------------- Point-in-polygon over munis ----------------------- //

type Ring = [number, number][];
type PolyRings = Ring[];
type MuniIndex = {
    id: number;
    name: string;
    polygons: PolyRings[];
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
        if (pointInRing(px, py, rings[i])) return false;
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

function findMunicipality(lon: number, lat: number, index: MuniIndex[]): MuniIndex | null {
    for (const m of index) {
        if (lon < m.minX || lon > m.maxX || lat < m.minY || lat > m.maxY) continue;
        for (const poly of m.polygons) {
            if (pointInPolygonRings(lon, lat, poly)) return m;
        }
    }
    return null;
}

// --------------------------------- Main ---------------------------------- //

async function main() {
    const { force } = parseArgs();
    fs.mkdirSync(OCC_CACHE_DIR, { recursive: true });

    const db = new Database(DB_PATH);

    console.log("Building Region VIII municipality index...");
    const muniIndex = buildMuniIndex(db);
    console.log(`Indexed ${muniIndex.length} municipalities.`);

    const species = db
        .query<{ id: number; scientific_name: string }, Record<string, never>>(
            `SELECT id, scientific_name FROM species WHERE status = 'approved' ORDER BY scientific_name`
        )
        .all({});

    console.log(`Species in DB: ${species.length}`);

    const insertOcc = db.prepare(
        `INSERT OR IGNORE INTO species_occurrences (species_id, municipality_id, status)
         VALUES ($s, $m, 'approved')`
    );

    let totalFetched = 0;
    let totalInBbox = 0;
    let totalMatched = 0;
    let totalInserted = 0;
    let totalDuplicates = 0;
    let speciesWithNewOcc = 0;
    let speciesUnmatched = 0;

    for (const sp of species) {
        process.stdout.write(`  ${sp.scientific_name} ... `);
        const usageKey = await getUsageKey(sp.scientific_name);
        if (!usageKey) {
            console.log("no GBIF taxon");
            speciesUnmatched++;
            continue;
        }

        const occurrences = await fetchOccurrencesForTaxon(usageKey, force);
        totalFetched += occurrences.length;

        let inBbox = 0;
        let matched = 0;
        let inserted = 0;
        let duplicates = 0;

        db.transaction(() => {
            for (const occ of occurrences) {
                const lat = occ.decimalLatitude!;
                const lon = occ.decimalLongitude!;
                if (
                    lat < BBOX.minLat || lat > BBOX.maxLat ||
                    lon < BBOX.minLon || lon > BBOX.maxLon
                ) continue;
                inBbox++;
                const muni = findMunicipality(lon, lat, muniIndex);
                if (!muni) continue;
                matched++;
                const changes = insertOcc.run({ $s: sp.id, $m: muni.id }).changes;
                if (changes > 0) inserted++;
                else duplicates++;
            }
        })();

        totalInBbox += inBbox;
        totalMatched += matched;
        totalInserted += inserted;
        totalDuplicates += duplicates;
        if (inserted > 0) speciesWithNewOcc++;

        console.log(
            `${occurrences.length} occ · ${matched} in muni · ${inserted} new · ${duplicates} dup`
        );

        await sleep(REQUEST_DELAY_MS);
    }

    const finalStats = db
        .query<
            { occ: number; muni: number; species_with_data: number },
            Record<string, never>
        >(
            `SELECT
                (SELECT COUNT(*) FROM species_occurrences WHERE status='approved') AS occ,
                (SELECT COUNT(DISTINCT municipality_id) FROM species_occurrences WHERE status='approved') AS muni,
                (SELECT COUNT(DISTINCT species_id) FROM species_occurrences WHERE status='approved') AS species_with_data`
        )
        .get({});

    console.log("----- GBIF Region VIII import summary -----");
    console.log(`Species processed:                ${species.length}`);
    console.log(`Species with no GBIF taxon:       ${speciesUnmatched}`);
    console.log(`Species with new occurrences:     ${speciesWithNewOcc}`);
    console.log(`Occurrences fetched (all PH bbox): ${totalFetched}`);
    console.log(`Inside bbox after re-check:       ${totalInBbox}`);
    console.log(`Matched to a municipality:        ${totalMatched}`);
    console.log(`Inserted (new) rows:              ${totalInserted}`);
    console.log(`Skipped (already in DB):          ${totalDuplicates}`);
    console.log(`-`);
    console.log(`Total occurrences in DB:          ${finalStats?.occ}`);
    console.log(`Municipalities with data:         ${finalStats?.muni} / ${muniIndex.length}`);
    console.log(`Species with at least one occ:    ${finalStats?.species_with_data}`);
    console.log(`Cache directory:                  ${OCC_CACHE_DIR}`);

    db.close();
}

await main();
