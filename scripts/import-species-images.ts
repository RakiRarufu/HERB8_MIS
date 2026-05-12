/**
 * Backfills the species.image_url + species.image_attribution columns from
 * the iNaturalist taxa API. iNat is free, no API key required, and returns
 * a curated `default_photo` per taxon along with the photographer's
 * attribution string (which we store and display verbatim).
 *
 *   GET https://api.inaturalist.org/v1/taxa?q=<scientific>&rank=species&per_page=1
 *
 * Each response is cached on disk under `data/image-cache/` so re-runs are
 * cheap and offline-safe. Pass --force to ignore the cache.
 */
import fs from "fs";
import path from "path";
import { Database } from "bun:sqlite";

const DB_PATH = path.join(__dirname, "..", "db.sqlite");
const CACHE_DIR = path.join(__dirname, "..", "data", "image-cache");
const INAT_BASE = "https://api.inaturalist.org/v1";
const REQUEST_DELAY_MS = 250; // iNat asks for ≤ ~1 req/sec; 250 ms keeps us safe.

type INatPhoto = {
    medium_url?: string;
    url?: string;
    attribution?: string;
};

type INatTaxon = {
    id: number;
    name: string;
    rank: string;
    default_photo?: INatPhoto | null;
};

type INatTaxaResponse = {
    results?: INatTaxon[];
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

// "Carica papaya L." → "Carica papaya"; iNat search prefers the bare binomial.
function canonicalBinomial(scientificName: string): string {
    const parts = scientificName.trim().split(/\s+/);
    return parts.slice(0, 2).join(" ");
}

async function fetchTaxon(scientificName: string, force: boolean): Promise<INatTaxon | null> {
    const cachePath = path.join(CACHE_DIR, `${safeKey(scientificName)}.json`);
    if (!force && fs.existsSync(cachePath)) {
        const cached = JSON.parse(fs.readFileSync(cachePath, "utf-8")) as INatTaxon | null;
        return cached;
    }
    const q = encodeURIComponent(canonicalBinomial(scientificName));
    const url = `${INAT_BASE}/taxa?q=${q}&rank=species&per_page=1`;
    let result: INatTaxon | null = null;
    try {
        const res = await fetch(url, { headers: { accept: "application/json" } });
        if (res.ok) {
            const body = (await res.json()) as INatTaxaResponse;
            result = body.results?.[0] ?? null;
        } else {
            console.warn(`  HTTP ${res.status} for ${url}`);
        }
    } catch (err) {
        console.warn(`  fetch failed: ${url}`, err);
    }
    fs.writeFileSync(cachePath, JSON.stringify(result));
    await sleep(REQUEST_DELAY_MS);
    return result;
}

async function main() {
    const { force } = parseArgs();
    fs.mkdirSync(CACHE_DIR, { recursive: true });

    const db = new Database(DB_PATH);
    const targets = db
        .query<{ id: number; scientific_name: string }, Record<string, never>>(
            `SELECT id, scientific_name
               FROM species
              WHERE image_url IS NULL OR image_url = ''
              ORDER BY scientific_name`
        )
        .all({});

    console.log(`Species missing image_url: ${targets.length}`);
    if (targets.length === 0) {
        db.close();
        return;
    }

    const update = db.prepare(
        `UPDATE species
            SET image_url = $url,
                image_attribution = $attr
          WHERE id = $id`
    );

    let resolved = 0;
    let noTaxon = 0;
    let noPhoto = 0;

    for (const sp of targets) {
        process.stdout.write(`  ${sp.scientific_name} ... `);
        const taxon = await fetchTaxon(sp.scientific_name, force);
        if (!taxon) {
            console.log("no taxon");
            noTaxon++;
            continue;
        }
        const photo = taxon.default_photo;
        const url = photo?.medium_url ?? photo?.url ?? null;
        if (!url) {
            console.log("no photo");
            noPhoto++;
            continue;
        }
        update.run({
            $id: sp.id,
            $url: url,
            $attr: photo?.attribution ?? null,
        });
        console.log("ok");
        resolved++;
    }

    console.log("----- Image import summary -----");
    console.log(`Resolved with image:        ${resolved}`);
    console.log(`Taxon found, no photo:      ${noPhoto}`);
    console.log(`Taxon not found in iNat:    ${noTaxon}`);
    console.log(`Cache directory:            ${CACHE_DIR}`);

    db.close();
}

await main();
