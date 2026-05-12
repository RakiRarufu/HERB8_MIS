/**
 * Supplements the species table with vernacular (common) names sourced from
 * GBIF's public taxonomy API. Same provider as the Herbolario occurrence
 * import, so license/attribution stays consistent.
 *
 *   1. /v1/species/match?name=<scientific>   -> usageKey
 *   2. /v1/species/{usageKey}/vernacularNames -> paginated vernacular list
 *
 * For each species, we store ordered vernacular names only when GBIF labels
 * them as languages used in Region VIII: Waray, Cebuano, Tagalog, or English.
 * The first stored name is mirrored to `species.local_name` as the primary
 * display name. Responses are cached on disk so re-runs are
 * cheap and offline-safe.
 *
 * Usage:
 *   bun run ./scripts/import-vernacular-names.ts
 *   bun run ./scripts/import-vernacular-names.ts --force  # re-fetch even cached
 */
import fs from "fs";
import path from "path";
import { Database } from "bun:sqlite";
import { addSpeciesLocalName, createBiodiversityTables, normalizeLocalNames } from "../db/biodiversity";

const DB_PATH = path.join(__dirname, "..", "db.sqlite");
const CACHE_DIR = path.join(__dirname, "..", "data", "vernacular-cache");
const GBIF_BASE = "https://api.gbif.org/v1";
const REQUEST_DELAY_MS = 100;

const REGION_LANGUAGE_PRIORITY = ["war", "ceb", "tgl", "eng"] as const;

type GbifMatch = {
    usageKey?: number;
    speciesKey?: number;
    matchType?: string;
    status?: string;
    canonicalName?: string;
};

type VernacularEntry = {
    vernacularName: string;
    language?: string;
    country?: string;
    source?: string;
};

type VernacularPage = {
    offset: number;
    limit: number;
    endOfRecords: boolean;
    results: VernacularEntry[];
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
            console.warn(`  HTTP ${res.status} for ${url}`);
            return null;
        }
        return (await res.json()) as T;
    } catch (err) {
        console.warn(`  fetch failed: ${url}`, err);
        return null;
    }
}

async function getMatch(scientificName: string, force: boolean): Promise<GbifMatch | null> {
    const cachePath = path.join(CACHE_DIR, `match_${safeKey(scientificName)}.json`);
    if (!force && fs.existsSync(cachePath)) {
        return JSON.parse(fs.readFileSync(cachePath, "utf-8")) as GbifMatch;
    }
    const url = `${GBIF_BASE}/species/match?kingdom=Plantae&strict=false&name=${encodeURIComponent(scientificName)}`;
    const data = await fetchJson<GbifMatch>(url);
    if (data) fs.writeFileSync(cachePath, JSON.stringify(data));
    await sleep(REQUEST_DELAY_MS);
    return data;
}

async function getVernaculars(usageKey: number, force: boolean): Promise<VernacularEntry[]> {
    const cachePath = path.join(CACHE_DIR, `vernaculars_${usageKey}.json`);
    if (!force && fs.existsSync(cachePath)) {
        return JSON.parse(fs.readFileSync(cachePath, "utf-8")) as VernacularEntry[];
    }
    const all: VernacularEntry[] = [];
    let offset = 0;
    const limit = 100;
    while (true) {
        const url = `${GBIF_BASE}/species/${usageKey}/vernacularNames?limit=${limit}&offset=${offset}`;
        const page = await fetchJson<VernacularPage>(url);
        if (!page) break;
        all.push(...(page.results ?? []));
        if (page.endOfRecords || (page.results?.length ?? 0) < limit) break;
        offset += limit;
        await sleep(REQUEST_DELAY_MS);
    }
    fs.writeFileSync(cachePath, JSON.stringify(all));
    await sleep(REQUEST_DELAY_MS);
    return all;
}

function pickVernaculars(entries: VernacularEntry[]): { name: string; language: string }[] {
    if (entries.length === 0) return [];
    const cleaned = entries
        .map((e) => ({
            ...e,
            language: (e.language ?? "").toLowerCase(),
            vernacularName: (e.vernacularName ?? "").trim(),
        }))
        .filter((e) => REGION_LANGUAGE_PRIORITY.includes(e.language as any))
        .filter((e) => e.vernacularName.length > 0);
    if (cleaned.length === 0) return [];

    const ranked = cleaned.slice().sort((a, b) => {
        return (
            REGION_LANGUAGE_PRIORITY.indexOf(a.language as any) -
            REGION_LANGUAGE_PRIORITY.indexOf(b.language as any)
        );
    });

    const names = normalizeLocalNames(ranked.map((entry) => entry.vernacularName));
    return names.map((name) => ({
        name,
        language: ranked.find((entry) => entry.vernacularName === name)?.language ?? "other",
    }));
}

async function main() {
    const { force } = parseArgs();
    fs.mkdirSync(CACHE_DIR, { recursive: true });

    const db = new Database(DB_PATH);
    createBiodiversityTables(db);
    const targets = db
        .query<{ id: number; scientific_name: string; local_name: string | null }, Record<string, never>>(
            `SELECT id, scientific_name, local_name
               FROM species
              ORDER BY scientific_name`
        )
        .all({});

    console.log(`Species to check for local names: ${targets.length}`);
    if (targets.length === 0) {
        db.close();
        return;
    }

    let resolved = 0;
    let namesFound = 0;
    let unmatched = 0;
    let noVernacular = 0;

    for (const sp of targets) {
        process.stdout.write(`  ${sp.scientific_name} ... `);
        const match = await getMatch(sp.scientific_name, force);
        const key = match?.usageKey ?? match?.speciesKey;
        if (!key) {
            console.log("no match");
            unmatched++;
            continue;
        }

        const vernaculars = await getVernaculars(key, force);
        const picked = pickVernaculars(vernaculars);
        if (picked.length === 0) {
            console.log(`no vernacular (${vernaculars.length} entries)`);
            noVernacular++;
            continue;
        }

        for (const entry of picked) addSpeciesLocalName(db, sp.id, entry);
        console.log(`-> ${picked.map((entry) => entry.name).join(", ")}`);
        resolved++;
        namesFound += picked.length;
    }

    console.log("----- Vernacular import summary -----");
    console.log(`Species with local names:   ${resolved}`);
    console.log(`Local name entries found:   ${namesFound}`);
    console.log(`Matched but no vernacular:  ${noVernacular}`);
    console.log(`Unmatched in GBIF:          ${unmatched}`);
    console.log(`Cache directory:            ${CACHE_DIR}`);

    db.close();
}

await main();
