import fs from "fs";
import { Database } from "bun:sqlite";
import type { Feature, FeatureCollection, MultiPolygon, Polygon, Position } from "geojson";
import { importGeoJSON } from "../db/db";

const database = __dirname + '/../db.sqlite';

const db = new Database(database);

const sourceDir = __dirname + '/../philippines-json-maps/2023/geojson/';

const sourceDirs = [
    sourceDir + 'country/hires/',
    sourceDir + 'regions/hires/',
    sourceDir + 'provdists/hires/',
    sourceDir + 'municities/hires/',
];

for (const specificSourceDir of sourceDirs) {
    for (const file of fs.readdirSync(specificSourceDir)) {
        if (file.endsWith('.json')) {
            console.log(`Importing ${specificSourceDir}${file}`);
            const filePath = specificSourceDir + file;
            const geojson = JSON.parse(fs.readFileSync(filePath, 'utf-8')) as FeatureCollection;

            importGeoJSON(db, geojson);
            console.log(`Imported ${specificSourceDir}${file}`);
        }
    }
}

// Tacloban City (PSGC 803747000) is missing from the 2023 hires dataset, so
// fall back to the 2019 dataset for its polygon and re-key it to the 2023
// PSGC scheme used everywhere else.
patchTaclobanFrom2019(db);

db.close();

function patchTaclobanFrom2019(db: Database) {
    const TACLOBAN_PSGC = 803747000;
    const LEYTE_PSGC = 803700000;
    const REGION_VIII_PSGC = 800000000;

    const existing = db
        .query<{ id: number }, { $id: number }>(
            "SELECT id FROM features WHERE id = $id AND geo_level = 'City'"
        )
        .get({ $id: TACLOBAN_PSGC });
    if (existing) {
        console.log("Tacloban City already present, skipping 2019 fallback.");
        return;
    }

    const fallbackPath =
        __dirname +
        '/../philippines-json-maps/2019/geojson/municties/hires/municities-province-ph083700000.0.1.json';
    const raw = JSON.parse(fs.readFileSync(fallbackPath, 'utf-8')) as FeatureCollection;
    const source = raw.features.find(
        (f) => (f.properties as { ADM3_EN?: string } | null)?.ADM3_EN === 'Tacloban City'
    );
    if (!source || !source.geometry) {
        throw new Error("Tacloban City not found in 2019 fallback dataset");
    }

    const geometry = source.geometry as Polygon | MultiPolygon;
    const { areaM2, perimeterM } = measureGeometry(geometry);

    const patched: Feature<Polygon | MultiPolygon> = {
        type: "Feature",
        geometry,
        properties: {
            adm1_psgc: REGION_VIII_PSGC,
            adm2_psgc: LEYTE_PSGC,
            adm3_psgc: TACLOBAN_PSGC,
            adm3_en: "Tacloban City",
            geo_level: "City",
            len_crs: Math.round(perimeterM),
            area_crs: Math.round(areaM2),
            len_km: Math.round(perimeterM / 1000),
            area_km2: Math.round(areaM2 / 1_000_000),
        },
    };

    console.log("Importing Tacloban City from 2019 fallback dataset");
    importGeoJSON(db, { type: "FeatureCollection", features: [patched] });
}

function measureGeometry(geometry: Polygon | MultiPolygon): { areaM2: number; perimeterM: number } {
    const polygons: Position[][][] =
        geometry.type === "Polygon" ? [geometry.coordinates] : geometry.coordinates;

    let latSum = 0;
    let latCount = 0;
    for (const poly of polygons) {
        for (const ring of poly) {
            for (const [, lat] of ring) {
                if (lat === undefined) {
                    continue; // Skip invalid latitudes
                }

                latSum += lat;
                latCount++;
            }
        }
    }
    const avgLat = latCount > 0 ? latSum / latCount : 0;
    const mPerDegLat = 111_132;
    const mPerDegLon = 111_132 * Math.cos((avgLat * Math.PI) / 180);

    let areaM2 = 0;
    let perimeterM = 0;
    for (const poly of polygons) {
        for (let r = 0; r < poly.length; r++) {
            const ring = poly[r] ?? [];
            let ringArea = 0;
            for (let i = 0; i < ring.length; i++) {
                const [lon1, lat1] = ring[i]!;
                const [lon2, lat2] = ring[(i + 1) % ring.length]!;
                
                if (lon1 === undefined || lat1 === undefined || lon2 === undefined || lat2 === undefined) {
                    continue; // Skip invalid points
                }
                
                const x1 = lon1 * mPerDegLon;
                const y1 = lat1 * mPerDegLat;
                const x2 = lon2 * mPerDegLon;
                const y2 = lat2 * mPerDegLat;

                ringArea += x1 * y2 - x2 * y1;
                perimeterM += Math.hypot(x2 - x1, y2 - y1);
            }
            ringArea = Math.abs(ringArea) / 2;
            areaM2 += r === 0 ? ringArea : -ringArea;
        }
    }
    return { areaM2, perimeterM };
}
