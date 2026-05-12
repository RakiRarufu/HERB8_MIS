/**
 * Discovers *new* herb / spice species from GBIF that occur in Region VIII
 * but aren't yet in our `species` table — and pulls their occurrences too.
 *
 * Sibling to `import-gbif-region8.ts`, which only enriches the 75 species
 * already in the DB. This one walks a curated list of taxa (genera mostly,
 * plus a few obviously-herb families) so the "herb and spice" scope stays
 * defensible — we don't crawl all of Plantae and hope for the best.
 *
 *   1. species/match?name=<genus|family>     -> taxonKey
 *   2. occurrence/search?taxonKey=...&country=PH&bbox=Region8&kingdomKey=6
 *   3. For each occurrence: insert species (if new) + species_occurrence
 *
 * Usage:
 *   bun run ./scripts/import-gbif-discovery.ts
 *   bun run ./scripts/import-gbif-discovery.ts --force  # bypass cache
 */
import fs from "fs";
import path from "path";
import { Database } from "bun:sqlite";

const DB_PATH = path.join(__dirname, "..", "db.sqlite");
const VERNACULAR_CACHE_DIR = path.join(__dirname, "..", "data", "vernacular-cache");
const DISCOVERY_CACHE_DIR = path.join(__dirname, "..", "data", "gbif-discovery-cache");
const GBIF_BASE = "https://api.gbif.org/v1";
const REQUEST_DELAY_MS = 200;
const PAGE_LIMIT = 300;
const REGION_CODE = 8;
const BBOX = { minLat: 9.5, maxLat: 13.0, minLon: 123.5, maxLon: 126.5 };

// Curated herb / spice taxa. Mostly genera (precise) with a handful of
// herb-dominant families for sweep coverage. GBIF's bbox filter then reduces
// each to the species actually present in Region VIII.
const TAXA: { name: string; rank: "GENUS" | "FAMILY" }[] = [
    // Core culinary/medicinal genera
    { name: "Acorus",        rank: "GENUS" },
    { name: "Allium",        rank: "GENUS" },
    { name: "Anethum",       rank: "GENUS" },
    { name: "Apium",         rank: "GENUS" },
    { name: "Artemisia",     rank: "GENUS" },
    { name: "Bixa",          rank: "GENUS" },
    { name: "Capsicum",      rank: "GENUS" },
    { name: "Carum",         rank: "GENUS" },
    { name: "Centella",      rank: "GENUS" },
    { name: "Cinnamomum",    rank: "GENUS" },
    { name: "Citrus",        rank: "GENUS" },
    { name: "Clerodendrum",  rank: "GENUS" },
    { name: "Coleus",        rank: "GENUS" },
    { name: "Coriandrum",    rank: "GENUS" },
    { name: "Crocus",        rank: "GENUS" },
    { name: "Cuminum",       rank: "GENUS" },
    { name: "Curcuma",       rank: "GENUS" },
    { name: "Cymbopogon",    rank: "GENUS" },
    { name: "Etlingera",     rank: "GENUS" },
    { name: "Foeniculum",    rank: "GENUS" },
    { name: "Hyptis",        rank: "GENUS" },
    { name: "Justicia",      rank: "GENUS" },
    { name: "Kaempferia",    rank: "GENUS" },
    { name: "Lantana",       rank: "GENUS" },
    { name: "Laurus",        rank: "GENUS" },
    { name: "Lavandula",     rank: "GENUS" },
    { name: "Mentha",        rank: "GENUS" },
    { name: "Moringa",       rank: "GENUS" },
    { name: "Murraya",       rank: "GENUS" },
    { name: "Myristica",     rank: "GENUS" },
    { name: "Nigella",       rank: "GENUS" },
    { name: "Ocimum",        rank: "GENUS" },
    { name: "Origanum",      rank: "GENUS" },
    { name: "Pandanus",      rank: "GENUS" },
    { name: "Peperomia",     rank: "GENUS" },
    { name: "Petroselinum",  rank: "GENUS" },
    { name: "Pimenta",       rank: "GENUS" },
    { name: "Pimpinella",    rank: "GENUS" },
    { name: "Piper",         rank: "GENUS" },
    { name: "Pogostemon",    rank: "GENUS" },
    { name: "Premna",        rank: "GENUS" },
    { name: "Rosmarinus",    rank: "GENUS" },
    { name: "Salvia",        rank: "GENUS" },
    { name: "Sesamum",       rank: "GENUS" },
    { name: "Syzygium",      rank: "GENUS" },
    { name: "Tagetes",       rank: "GENUS" },
    { name: "Thymus",        rank: "GENUS" },
    { name: "Tinospora",     rank: "GENUS" },
    { name: "Trigonella",    rank: "GENUS" },
    { name: "Vanilla",       rank: "GENUS" },
    { name: "Vitex",         rank: "GENUS" },
    { name: "Zingiber",      rank: "GENUS" },

    // Sweep families that are predominantly herbs/spices
    { name: "Lamiaceae",     rank: "FAMILY" },
    { name: "Zingiberaceae", rank: "FAMILY" },
    { name: "Piperaceae",    rank: "FAMILY" },
    { name: "Apiaceae",      rank: "FAMILY" },
    { name: "Lauraceae",     rank: "FAMILY" },
    { name: "Acoraceae",     rank: "FAMILY" },
    { name: "Pedaliaceae",   rank: "FAMILY" },
    { name: "Bixaceae",      rank: "FAMILY" },
];

type GbifMatch = {
    usageKey?: number;
    speciesKey?: number;
    rank?: string;
    matchType?: string;
};

type Occurrence = {
    species?: string;
    scientificName?: string;
    canonicalName?: string;
    family?: string;
    genus?: string;
    rank?: string;
    taxonRank?: string;
    decimalLatitude?: number;
    decimalLongitude?: number;
    speciesKey?: number;
    acceptedScientificName?: string;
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

function safeKey(s: string): string {
    return s.replace(/[^A-Za-z0-9]+/g, "_").slice(0, 120);
}

/**
 * "Alpinia elegans (C. Presl) K. Schum." -> "Alpinia elegans"
 * Strips the author citation off a botanical name so two records that refer
 * to the same taxon collapse to the same key. Returns "" if the input isn't
 * a binomial (i.e. has < 2 words).
 */
function canonicalBinomial(scientificName: string): string {
    const parts = (scientificName ?? "").trim().split(/\s+/);
    if (parts.length < 2) return "";
    return `${parts[0]} ${parts[1]}`;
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

async function resolveTaxonKey(
    name: string,
    rank: "GENUS" | "FAMILY"
): Promise<number | null> {
    const cachePath = path.join(VERNACULAR_CACHE_DIR, `match_${safeKey(name)}_${rank}.json`);
    if (fs.existsSync(cachePath)) {
        const cached = JSON.parse(fs.readFileSync(cachePath, "utf-8")) as GbifMatch | null;
        if (cached?.usageKey) return cached.usageKey;
    }
    const url = `${GBIF_BASE}/species/match?kingdom=Plantae&rank=${rank}&strict=false&name=${encodeURIComponent(name)}`;
    const data = await fetchJson<GbifMatch>(url);
    await sleep(REQUEST_DELAY_MS);
    if (data) {
        fs.mkdirSync(VERNACULAR_CACHE_DIR, { recursive: true });
        fs.writeFileSync(cachePath, JSON.stringify(data));
    }
    return data?.usageKey ?? null;
}

async function fetchOccurrencesForKey(
    taxonKey: number,
    label: string,
    force: boolean
): Promise<Occurrence[]> {
    const cachePath = path.join(DISCOVERY_CACHE_DIR, `${safeKey(label)}_${taxonKey}.json`);
    if (!force && fs.existsSync(cachePath)) {
        return JSON.parse(fs.readFileSync(cachePath, "utf-8")) as Occurrence[];
    }
    const all: Occurrence[] = [];
    let offset = 0;
    while (true) {
        const url =
            `${GBIF_BASE}/occurrence/search?` +
            `taxonKey=${taxonKey}` +
            `&kingdomKey=6` +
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
                all.push(r);
            }
        }
        if (page.endOfRecords || (page.results?.length ?? 0) < PAGE_LIMIT) break;
        offset += PAGE_LIMIT;
        await sleep(REQUEST_DELAY_MS);
    }
    fs.mkdirSync(DISCOVERY_CACHE_DIR, { recursive: true });
    fs.writeFileSync(cachePath, JSON.stringify(all));
    return all;
}

// ---- Point-in-polygon over Region VIII municipalities (mirrors siblings) -- //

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
        if (yi > py !== yj > py && px < ((xj - xi) * (py - yi)) / (yj - yi + 1e-18) + xi) {
            inside = !inside;
        }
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
function findMunicipality(lon: number, lat: number, idx: MuniIndex[]): MuniIndex | null {
    for (const m of idx) {
        if (lon < m.minX || lon > m.maxX || lat < m.minY || lat > m.maxY) continue;
        for (const poly of m.polygons) {
            if (pointInPolygonRings(lon, lat, poly)) return m;
        }
    }
    return null;
}

// ---- Species record extraction from a GBIF occurrence ---- //

function extractSpeciesRecord(occ: Occurrence): {
    scientificName: string;
    genus: string;
    family: string;
} | null {
    // Only keep occurrences identified to species rank.
    const rank = (occ.taxonRank || occ.rank || "").toUpperCase();
    if (rank && rank !== "SPECIES" && rank !== "SUBSPECIES" && rank !== "VARIETY") return null;

    // Use canonicalName / species when available so we don't end up with a
    // different scientificName for every author-string variation.
    const sciRaw = (
        occ.canonicalName ||
        occ.species ||
        occ.acceptedScientificName ||
        occ.scientificName ||
        ""
    ).trim();
    if (!sciRaw) return null;

    const parts = sciRaw.split(/\s+/);
    if (parts.length < 2) return null; // genus only, skip
    const scientificName = sciRaw;
    const genus = (occ.genus || parts[0] || "").trim();
    const family = (occ.family || "").trim();
    if (!genus || !family) return null;
    return { scientificName, genus, family };
}

// --------------------------------- Main ---------------------------------- //

async function main() {
    const { force } = parseArgs();
    fs.mkdirSync(DISCOVERY_CACHE_DIR, { recursive: true });

    const db = new Database(DB_PATH);
    console.log("Building Region VIII municipality index...");
    const muniIndex = buildMuniIndex(db);
    console.log(`Indexed ${muniIndex.length} municipalities.`);

    const insertSpecies = db.prepare(
        `INSERT OR IGNORE INTO species
            (scientific_name, local_name, genus, family, status)
         VALUES ($sn, NULL, $g, $f, 'approved')`
    );
    const selectSpeciesId = db.prepare(
        `SELECT id FROM species WHERE scientific_name = $sn`
    );
    const insertOcc = db.prepare(
        `INSERT OR IGNORE INTO species_occurrences
            (species_id, municipality_id, status)
         VALUES ($s, $m, 'approved')`
    );

    // Canonical-binomial → species id. Lets us reuse "Alpinia elegans
    // (C. Presl) K. Schum." (Herbolario, with author) when GBIF only gives
    // us "Alpinia elegans" (canonicalName, no author). Without this map the
    // INSERT OR IGNORE creates a second row because UNIQUE is on the literal
    // scientific_name string.
    const canonicalToId = new Map<string, number>();
    for (const r of db.query<{ id: number; scientific_name: string }, Record<string, never>>(
        `SELECT id, scientific_name FROM species WHERE status='approved'`
    ).all({})) {
        const c = canonicalBinomial(r.scientific_name);
        if (c && !canonicalToId.has(c)) canonicalToId.set(c, r.id);
    }

    const speciesIdCache = new Map<string, number>();
    const seenTaxonKeys = new Set<number>();

    let totalFetched = 0;
    let totalDroppedNotSpecies = 0;
    let totalDroppedOutsideMuni = 0;
    let totalNewSpecies = 0;
    let totalNewOcc = 0;
    let totalDupOcc = 0;

    for (const taxon of TAXA) {
        process.stdout.write(`Resolving ${taxon.rank.toLowerCase()} ${taxon.name} ... `);
        const key = await resolveTaxonKey(taxon.name, taxon.rank);
        if (!key) {
            console.log("no taxon key");
            continue;
        }
        if (seenTaxonKeys.has(key)) {
            console.log(`taxonKey=${key} already crawled, skipping`);
            continue;
        }
        seenTaxonKeys.add(key);
        console.log(`taxonKey=${key}`);

        const occurrences = await fetchOccurrencesForKey(key, `${taxon.rank}_${taxon.name}`, force);
        totalFetched += occurrences.length;

        let perTaxonNewSpecies = 0;
        let perTaxonNewOcc = 0;
        let perTaxonDupOcc = 0;

        db.transaction(() => {
            for (const occ of occurrences) {
                const muni = findMunicipality(occ.decimalLongitude!, occ.decimalLatitude!, muniIndex);
                if (!muni) { totalDroppedOutsideMuni++; continue; }

                const rec = extractSpeciesRecord(occ);
                if (!rec) { totalDroppedNotSpecies++; continue; }

                let sid = speciesIdCache.get(rec.scientificName);
                if (sid === undefined) {
                    // Match against existing rows by canonical binomial first,
                    // so authored Herbolario entries get reused instead of
                    // spawning bare-canonical duplicates.
                    const canonical = canonicalBinomial(rec.scientificName);
                    const existingId = canonical ? canonicalToId.get(canonical) : undefined;
                    if (existingId !== undefined) {
                        sid = existingId;
                    } else {
                        const before = insertSpecies.run({
                            $sn: rec.scientificName,
                            $g:  rec.genus,
                            $f:  rec.family,
                        }).changes;
                        if (before > 0) { perTaxonNewSpecies++; totalNewSpecies++; }
                        const row = selectSpeciesId.get({ $sn: rec.scientificName }) as { id: number } | undefined;
                        if (!row) continue;
                        sid = row.id;
                        if (canonical) canonicalToId.set(canonical, sid);
                    }
                    speciesIdCache.set(rec.scientificName, sid);
                }

                const inserted = insertOcc.run({ $s: sid, $m: muni.id }).changes;
                if (inserted > 0) { perTaxonNewOcc++; totalNewOcc++; }
                else { perTaxonDupOcc++; totalDupOcc++; }
            }
        })();

        console.log(
            `  ${occurrences.length} occ -> +${perTaxonNewSpecies} species, +${perTaxonNewOcc} occ rows (dup: ${perTaxonDupOcc})`
        );
        await sleep(REQUEST_DELAY_MS);
    }

    const finalStats = db
        .query<
            { species: number; occ: number; muni: number; species_with_data: number },
            Record<string, never>
        >(
            `SELECT
                (SELECT COUNT(*) FROM species WHERE status='approved') AS species,
                (SELECT COUNT(*) FROM species_occurrences WHERE status='approved') AS occ,
                (SELECT COUNT(DISTINCT municipality_id) FROM species_occurrences WHERE status='approved') AS muni,
                (SELECT COUNT(DISTINCT species_id) FROM species_occurrences WHERE status='approved') AS species_with_data`
        )
        .get({});

    console.log("----- GBIF discovery summary -----");
    console.log(`Taxa crawled:                      ${TAXA.length}`);
    console.log(`Occurrences fetched:               ${totalFetched}`);
    console.log(`Dropped (not species rank):        ${totalDroppedNotSpecies}`);
    console.log(`Dropped (outside any municipality):${totalDroppedOutsideMuni}`);
    console.log(`New species inserted:              ${totalNewSpecies}`);
    console.log(`New occurrence rows inserted:      ${totalNewOcc}`);
    console.log(`Duplicate occurrences:             ${totalDupOcc}`);
    console.log(`-`);
    console.log(`Species in DB (approved):          ${finalStats?.species}`);
    console.log(`Occurrences in DB:                 ${finalStats?.occ}`);
    console.log(`Municipalities with data:          ${finalStats?.muni} / ${muniIndex.length}`);
    console.log(`Species with at least one occ:     ${finalStats?.species_with_data}`);
    console.log(`Cache directory:                   ${DISCOVERY_CACHE_DIR}`);

    db.close();
}

await main();
