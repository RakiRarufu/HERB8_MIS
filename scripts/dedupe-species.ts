/**
 * Merges duplicate species rows that share the same canonical binomial
 * (genus + species epithet) but differ only by author citation.
 *
 *   Acorus calamus L.        ┐
 *   Acorus calamus           ┘  → keep "Acorus calamus L.", merge occurrences
 *
 * The Herbolario import writes full Darwin Core names with author strings;
 * the GBIF discovery sweep used the bare canonical name. UNIQUE on
 * `species.scientific_name` is a literal-string constraint, so the same
 * taxon ends up as two rows. This script re-points `species_occurrences`
 * from the duplicate to the kept row (INSERT OR IGNORE absorbs collisions
 * with the kept row's existing rows) and deletes the duplicate.
 *
 * The script prefers the row WITH an author string as the kept row, since
 * that is the more taxonomically complete record. Ties are broken by
 * lower id (the older row).
 *
 * Usage:
 *   bun run ./scripts/dedupe-species.ts
 *   bun run ./scripts/dedupe-species.ts --dry-run    # report what would change
 */
import path from "path";
import { Database } from "bun:sqlite";

const DB_PATH = path.join(__dirname, "..", "db.sqlite");

function parseArgs(): { dryRun: boolean } {
    return { dryRun: process.argv.slice(2).includes("--dry-run") };
}

function canonicalBinomial(scientificName: string): string {
    const parts = (scientificName ?? "").trim().split(/\s+/);
    if (parts.length < 2) return "";
    return `${parts[0]} ${parts[1]}`;
}

function hasAuthor(scientificName: string): boolean {
    // True iff the name contains anything beyond the genus + species epithet.
    return (scientificName ?? "").trim().split(/\s+/).length > 2;
}

type SpeciesRow = { id: number; scientific_name: string };

function pickKeeper(rows: SpeciesRow[]): SpeciesRow {
    // Prefer the canonical (author-less) row; fall back to the lowest id.
    const bare = rows.filter((r) => !hasAuthor(r.scientific_name));
    const pool = bare.length > 0 ? bare : rows;
    return pool.slice().sort((a, b) => a.id - b.id)[0];
}

function main() {
    const { dryRun } = parseArgs();
    const db = new Database(DB_PATH);

    const species = db
        .query<SpeciesRow, Record<string, never>>(
            `SELECT id, scientific_name FROM species WHERE status = 'approved'`
        )
        .all({});

    const groups = new Map<string, SpeciesRow[]>();
    for (const r of species) {
        const c = canonicalBinomial(r.scientific_name);
        if (!c) continue;
        if (!groups.has(c)) groups.set(c, []);
        groups.get(c)!.push(r);
    }

    const collisions = [...groups.entries()].filter(([, rows]) => rows.length > 1);
    console.log(`Canonical collisions: ${collisions.length}`);

    const repointOcc = db.prepare(
        `UPDATE OR IGNORE species_occurrences
            SET species_id = $keep
          WHERE species_id = $drop`
    );
    const deleteOrphanOcc = db.prepare(
        `DELETE FROM species_occurrences WHERE species_id = $drop`
    );
    const deleteSpecies = db.prepare(`DELETE FROM species WHERE id = $drop`);

    let mergedRows = 0;
    let movedOcc = 0;
    let collapsedOcc = 0;

    const renameSpecies = db.prepare(
        `UPDATE OR IGNORE species SET scientific_name = $name WHERE id = $id`
    );

    let renamedRows = 0;

    db.transaction(() => {
        // Pass 1 — merge duplicate rows down to a single keeper per canonical.
        for (const [canonical, rows] of collisions) {
            const keep = pickKeeper(rows);
            const drops = rows.filter((r) => r.id !== keep.id);
            console.log(`  ${canonical}`);
            console.log(`    keep   #${keep.id}  ${keep.scientific_name}`);
            for (const drop of drops) {
                console.log(`    merge  #${drop.id}  ${drop.scientific_name}`);
                if (dryRun) continue;
                const beforeOcc = db
                    .query<{ c: number }, { $id: number }>(
                        `SELECT COUNT(*) AS c FROM species_occurrences WHERE species_id = $id`
                    )
                    .get({ $id: drop.id })?.c ?? 0;

                const moved = repointOcc.run({ $keep: keep.id, $drop: drop.id }).changes;
                const remaining = beforeOcc - moved;
                if (remaining > 0) deleteOrphanOcc.run({ $drop: drop.id });
                deleteSpecies.run({ $drop: drop.id });

                movedOcc += moved;
                collapsedOcc += remaining;
                mergedRows += 1;
            }
        }

        // Pass 2 — strip author citations from every surviving species name.
        // Catches Herbolario rows that never had a duplicate but still carry
        // a verbose `Genus species (Author) Reviser` form.
        const survivors = db
            .query<SpeciesRow, Record<string, never>>(
                `SELECT id, scientific_name FROM species WHERE status = 'approved'`
            )
            .all({});
        for (const r of survivors) {
            const canonical = canonicalBinomial(r.scientific_name);
            if (!canonical || canonical === r.scientific_name) continue;
            if (dryRun) {
                console.log(`    rename #${r.id}  "${r.scientific_name}" -> "${canonical}"`);
                continue;
            }
            const result = renameSpecies.run({ $id: r.id, $name: canonical });
            if (result.changes > 0) renamedRows += 1;
            // changes === 0 means the canonical name was already taken (rare;
            // the merge pass should have collapsed those, but UPDATE OR IGNORE
            // keeps us safe if it didn't).
        }
    })();

    console.log("----- dedupe summary -----");
    console.log(`Canonical collisions found:   ${collisions.length}`);
    console.log(`Duplicate species rows merged:${mergedRows}`);
    console.log(`Occurrence rows re-pointed:   ${movedOcc}`);
    console.log(`Occurrence rows collapsed:    ${collapsedOcc} (already on keeper)`);
    console.log(`Species names normalised:     ${renamedRows} (author citation stripped)`);
    if (dryRun) console.log(`(dry-run — no changes written)`);

    db.close();
}

main();
