/**
 * One-shot orchestrator for the entire HERB8 import pipeline.
 *
 *   bun run seed                       full pipeline against the existing DB
 *   bun run seed -- --reset            wipe db.sqlite first, then full pipeline
 *   bun run seed -- --only=images      run a single step
 *   bun run seed -- --skip=images      skip one or more steps (comma-separated)
 *   bun run seed -- --from=vernacular  start at a step and continue from there
 *   bun run seed -- --list             print the step list and exit
 *
 * Each step is just a `bun run scripts/<file>.ts` subprocess so the
 * underlying scripts remain runnable on their own. Stdio is inherited so
 * progress lines stream live.
 */
import fs from "fs";
import path from "path";

type Step = {
    id: string;
    label: string;
    script: string;
    skipOnReuse?: boolean; // informational only
};

const STEPS: Step[] = [
    { id: "setup",       label: "Create / migrate database tables",          script: "setup-db.ts" },
    { id: "geo",         label: "Import geographic features (with Tacloban patch)", script: "import-data.ts" },
    { id: "herbolario",  label: "Import Herbolario species + occurrences",   script: "import-herbolario.ts" },
    { id: "discovery",   label: "Discover new herb / spice species (curated GBIF taxa)", script: "import-gbif-discovery.ts" },
    { id: "occurrences", label: "Enrich occurrences for every species (GBIF Region VIII)", script: "import-gbif-region8.ts" },
    { id: "vernacular",  label: "Backfill local names (GBIF vernacularNames)", script: "import-vernacular-names.ts" },
    { id: "images",      label: "Backfill species images (iNaturalist)",     script: "import-species-images.ts" },
    { id: "dedupe",      label: "Merge species rows that differ only by author citation", script: "dedupe-species.ts" },
];

const DB_FILES = ["db.sqlite", "db.sqlite-shm", "db.sqlite-wal"];
const SCRIPTS_DIR = __dirname;
const ROOT = path.join(__dirname, "..");

type Args = {
    reset: boolean;
    list: boolean;
    only?: string;
    skip: Set<string>;
    from?: string;
    forwardArgs: string[];
};

function parseArgs(): Args {
    const args: Args = {
        reset: false,
        list: false,
        skip: new Set(),
        forwardArgs: [],
    };
    for (const raw of process.argv.slice(2)) {
        if (raw === "--reset") args.reset = true;
        else if (raw === "--list") args.list = true;
        else if (raw.startsWith("--only=")) args.only = raw.slice("--only=".length);
        else if (raw.startsWith("--from=")) args.from = raw.slice("--from=".length);
        else if (raw.startsWith("--skip=")) {
            for (const id of raw.slice("--skip=".length).split(",")) {
                if (id.trim()) args.skip.add(id.trim());
            }
        } else if (raw.startsWith("--")) {
            // Pass any other --flag through to the underlying scripts (e.g. --force).
            args.forwardArgs.push(raw);
        }
    }
    return args;
}

function validateStepId(id: string | undefined, label: string) {
    if (!id) return;
    if (!STEPS.some((s) => s.id === id)) {
        const valid = STEPS.map((s) => s.id).join(", ");
        console.error(`Unknown step id "${id}" for ${label}. Known: ${valid}`);
        process.exit(2);
    }
}

function selectSteps(args: Args): Step[] {
    if (args.only) {
        return STEPS.filter((s) => s.id === args.only);
    }
    let steps = STEPS;
    if (args.from) {
        const startIdx = steps.findIndex((s) => s.id === args.from);
        steps = steps.slice(startIdx);
    }
    return steps.filter((s) => !args.skip.has(s.id));
}

function resetDatabase() {
    let removed = 0;
    for (const name of DB_FILES) {
        const p = path.join(ROOT, name);
        if (fs.existsSync(p)) {
            fs.unlinkSync(p);
            removed++;
        }
    }
    console.log(`[reset] removed ${removed} database file(s)`);
}

function fmt(ms: number): string {
    if (ms < 1000) return `${ms} ms`;
    const s = ms / 1000;
    if (s < 60) return `${s.toFixed(1)} s`;
    const m = Math.floor(s / 60);
    const rest = (s - m * 60).toFixed(0);
    return `${m}m ${rest}s`;
}

async function runStep(step: Step, forwardArgs: string[]): Promise<number> {
    const banner = `── ${step.id.padEnd(12)} ${step.label}`;
    console.log("\n" + banner);
    console.log("─".repeat(Math.max(banner.length, 60)));
    const start = Date.now();
    const proc = Bun.spawn(
        ["bun", "run", path.join(SCRIPTS_DIR, step.script), ...forwardArgs],
        { stdio: ["inherit", "inherit", "inherit"], cwd: ROOT }
    );
    const code = await proc.exited;
    const dur = Date.now() - start;
    if (code === 0) {
        console.log(`✓ ${step.id} done in ${fmt(dur)}`);
    } else {
        console.error(`✗ ${step.id} exited with code ${code} after ${fmt(dur)}`);
    }
    return code ?? 0;
}

async function main() {
    const args = parseArgs();
    validateStepId(args.only, "--only");
    validateStepId(args.from, "--from");
    for (const id of args.skip) validateStepId(id, "--skip");

    if (args.list) {
        console.log("Pipeline steps (in order):");
        for (const s of STEPS) console.log(`  ${s.id.padEnd(12)} ${s.label}`);
        return;
    }

    if (args.reset) resetDatabase();

    const steps = selectSteps(args);
    if (steps.length === 0) {
        console.log("No steps selected.");
        return;
    }

    console.log(`Running ${steps.length} step${steps.length === 1 ? "" : "s"}:`);
    for (const s of steps) console.log(`  · ${s.id} — ${s.label}`);

    const overallStart = Date.now();
    for (const step of steps) {
        const code = await runStep(step, args.forwardArgs);
        if (code !== 0) {
            console.error(`\nPipeline halted at step "${step.id}".`);
            process.exit(code);
        }
    }
    console.log(`\nAll done in ${fmt(Date.now() - overallStart)}.`);
}

await main();
