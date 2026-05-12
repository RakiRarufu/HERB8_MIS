import { Database } from "bun:sqlite";
import type { FeatureCollection, Polygon, MultiPolygon, Feature } from "geojson";

export function createTables(db: Database) {
    db.run("PRAGMA foreign_keys = ON;");
    db.run("PRAGMA journal_mode = WAL;");

    db.run(`
        CREATE TABLE IF NOT EXISTS features (
            id        INT8    NOT NULL,
            name      TEXT    NOT NULL,
            geo_level TEXT    NOT NULL CHECK (geo_level in ('Reg', 'Prov', 'Dist', 'Mun', 'Bgy', 'City')),
            len_crs   INT8    NOT NULL,
            area_crs  INT8    NOT NULL,
            len_km    INT8    NOT NULL,
            area_km2  INT8    NOT NULL,
            PRIMARY KEY (id, geo_level)
        );
    `);

    db.run(`
        CREATE TABLE IF NOT EXISTS geometries (
            id              INTEGER PRIMARY KEY AUTOINCREMENT,
            feature_id      INT8    NOT NULL REFERENCES features (id) ON DELETE CASCADE,
            geometry_type   TEXT    NOT NULL CHECK (geometry_type IN ('Polygon', 'MultiPolygon')),
            coordinates     TEXT    NOT NULL  -- GeoJSON coordinate array, serialized as JSON
        );
    `);

    db.run(`CREATE INDEX IF NOT EXISTS idx_features_id        ON features (id);`);
    db.run(`CREATE INDEX IF NOT EXISTS idx_features_geo_level ON features (geo_level);`);
    db.run(`CREATE INDEX IF NOT EXISTS idx_features_name      ON features (name);`);

    db.run(`CREATE INDEX IF NOT EXISTS idx_geometries_feature_id    ON geometries (feature_id);`);
    db.run(`CREATE INDEX IF NOT EXISTS idx_geometries_geometry_type ON geometries (geometry_type);`);
}

export type FeatureRow = {
    id: number;
    name: string;
    geo_level: "Reg" | "Prov" | "Dist" | "Mun" | "Bgy" | "City";
    len_crs: number;
    area_crs: number;
    len_km: number;
    area_km2: number;
};

export type GeometryRow = {
    id: number;
    feature_id: number;
    geometry_type: "Polygon" | "MultiPolygon";
    coordinates: string;
};

export type JoinedFeatureRow = FeatureRow & {
    geometry: GeometryRow;
};

export type BaseFeatureProperties = {
    len_crs: number;
    area_crs: number;
    len_km: number;
    area_km2: number;
};

export type Adm1FeatureProperties = {
    adm1_psgc: number;
    adm1_en: string;
    geo_level: "Reg";
} & BaseFeatureProperties;

export type Adm2FeatureProperties = {
    adm1_psgc: number;
    adm2_psgc: number;
    adm2_en: string;
    geo_level: "Prov" | "Dist";
} & BaseFeatureProperties;

export type Adm3FeatureProperties = {
    adm1_psgc: number;
    adm2_psgc: number;
    adm3_psgc: number;
    adm3_en: string;
    geo_level: "Mun" | "City";
} & BaseFeatureProperties;

export type Adm4FeatureProperties = {
    adm1_psgc: number;
    adm2_psgc: number;
    adm3_psgc: number;
    adm4_psgc: number;
    adm4_en: string;
    geo_level: "Bgy";
} & BaseFeatureProperties;

export type FeatureProperties = Adm1FeatureProperties |
                         Adm2FeatureProperties |
                         Adm3FeatureProperties |
                         Adm4FeatureProperties;

export function importGeoJSON(db: Database, geojson: FeatureCollection) {
    const insertGeometry = db.prepare(`
        INSERT INTO geometries (feature_id, geometry_type, coordinates)
        VALUES ($feature_id, $geometry_type, $coordinates)
    `);

    const insertFeature = db.prepare(`
        INSERT INTO features (id, name, geo_level, len_crs, area_crs, len_km, area_km2)
        VALUES ($id, $name, $geo_level, $len_crs, $area_crs, $len_km, $area_km2)
    `);

    db.transaction(() => {
        for (const feature of geojson?.features ?? []) {
            const p = feature.properties! as FeatureProperties;

            if (feature === null) {
                console.log("Skipping feature with null:", p);
                continue;
            }

            if (feature.geometry === null) {
                console.log("Skipping feature with null geometry:", p);
                continue;
            }

            if (p.geo_level === null) {
                console.log("Skipping feature with null geo_level:", p);
                continue;
            }

            let id = 0;
            let name = '';

            const geoLevel = p.geo_level;
            switch (geoLevel) {
                case "Reg":
                    id = p.adm1_psgc;
                    name = p.adm1_en;
                    break;
                case "Prov":
                case "Dist":
                    id = p.adm2_psgc;
                    name = p.adm2_en;
                    break;
                case "Mun":
                case "City":
                    id = p.adm3_psgc;
                    name = p.adm3_en;
                    break;
                case "Bgy":
                    id = p.adm4_psgc;
                    name = p.adm4_en;
                    break;
                default:
                    throw new Error(`Unknown geo_level: ${geoLevel}`);
            }

            insertFeature.run({
                $id: id,
                $name: name,
                $geo_level: geoLevel,
                $len_crs: p.len_crs,
                $area_crs: p.area_crs,
                $len_km: p.len_km,
                $area_km2: p.area_km2,
            });

            insertGeometry.run({
                $feature_id: id,
                $geometry_type: feature.geometry.type,
                $coordinates: JSON.stringify(
                    (feature.geometry as Polygon | MultiPolygon).coordinates
                ),
            });
        }
    })();
}

function rowToProperties(row: FeatureRow): FeatureProperties {
    const baseProps: BaseFeatureProperties = {
        len_crs: row.len_crs,
        area_crs: row.area_crs,
        len_km: row.len_km,
        area_km2: row.area_km2,
    };

    switch (row.geo_level) {
        case "Reg":
            return {
                ...baseProps,
                adm1_psgc: row.id,
                adm1_en: row.name,
                geo_level: "Reg",
            } as Adm1FeatureProperties;
        // 2023 PSGC layout for ids stored here: R(R)|PPP|MM|BBB
        // (region 1-2 digits, province 3, muni 2, barangay 3 — totalling
        // 9 or 10 digits as integers). Parent codes extract by zeroing
        // out the lower digits.
        case "Prov":
        case "Dist":
            return {
                ...baseProps,
                adm1_psgc: Math.floor(row.id / 100000000) * 100000000, // region
                adm2_psgc: row.id,
                adm2_en: row.name,
                geo_level: row.geo_level as "Prov" | "Dist",
            } as Adm2FeatureProperties;
        case "Mun":
        case "City":
            return {
                ...baseProps,
                adm1_psgc: Math.floor(row.id / 100000000) * 100000000, // region
                adm2_psgc: Math.floor(row.id / 100000)    * 100000,    // province / district
                adm3_psgc: row.id,
                adm3_en: row.name,
                geo_level: row.geo_level as "Mun" | "City",
            } as Adm3FeatureProperties;
        case "Bgy":
            return {
                ...baseProps,
                adm1_psgc: Math.floor(row.id / 100000000) * 100000000, // region
                adm2_psgc: Math.floor(row.id / 100000)    * 100000,    // province / district
                adm3_psgc: Math.floor(row.id / 1000)      * 1000,      // muni / city
                adm4_psgc: row.id,
                adm4_en: row.name,
                geo_level: "Bgy",
            } as Adm4FeatureProperties;
        default:
            throw new Error(`Unknown geo_level: ${row.geo_level}`);
    }
}

function rowToGeometry(row: GeometryRow): Polygon | MultiPolygon {
    return {
        type: row.geometry_type,
        coordinates: JSON.parse(row.coordinates),
    } as Polygon | MultiPolygon;
}

function rowToFeature(featureRow: FeatureRow, geometryRow: GeometryRow): Feature<Polygon | MultiPolygon> {
    return {
        type: "Feature",
        geometry: rowToGeometry(geometryRow),
        properties: rowToProperties(featureRow),
    }
}

function rowsToFeatureCollection(rows: JoinedFeatureRow[]): FeatureCollection<Polygon | MultiPolygon> {
    return {
        type: "FeatureCollection",
        features: rows.map(row => rowToFeature(row, row.geometry)),
    };
}

const BASE_MUNICIPALITY_SELECT = `
    SELECT
        f.id,
        f.name,
        f.geo_level,
        f.len_crs,
        f.area_crs,
        f.len_km,
        f.area_km2,
        g.id AS geometry_id,
        g.geometry_type,
        g.coordinates
    FROM features f
    JOIN geometries g ON f.id = g.feature_id
    WHERE f.geo_level IN ('Mun', 'City')
`;

const BASE_PROVINCE_SELECT = `
    SELECT
        f.id,
        f.name,
        f.geo_level,
        f.len_crs,
        f.area_crs,
        f.len_km,
        f.area_km2,
        g.id AS geometry_id,
        g.geometry_type,
        g.coordinates
    FROM features f
    JOIN geometries g ON f.id = g.feature_id
    WHERE f.geo_level = 'Prov'
`;

type RawFeatureRow = {
    id: number;
    name: string;
    geo_level: FeatureRow["geo_level"];
    len_crs: number;
    area_crs: number;
    len_km: number;
    area_km2: number;
    geometry_id: number;
    geometry_type: GeometryRow["geometry_type"];
    coordinates: string;
};

function toJoinedFeatureRow(row: RawFeatureRow): JoinedFeatureRow {
    return {
        id: row.id,
        name: row.name,
        geo_level: row.geo_level,
        len_crs: row.len_crs,
        area_crs: row.area_crs,
        len_km: row.len_km,
        area_km2: row.area_km2,
        geometry: {
            id: row.geometry_id,
            feature_id: row.id,
            geometry_type: row.geometry_type,
            coordinates: row.coordinates,
        },
    };
}

export function getMunicipalitiesByRegion(
    db: Database,
    regionCode: number
): FeatureCollection<Polygon | MultiPolygon> {
    const rows = db
        .query<RawFeatureRow, { $regionCode: number }>(
            `${BASE_MUNICIPALITY_SELECT}
             AND f.id / 100000000 = $regionCode`
        )
        .all({ $regionCode: regionCode });

    return rowsToFeatureCollection(rows.map(toJoinedFeatureRow));
}

export function getMunicipalitiesByRegionWithBiodiversity(
    db: Database,
    regionCode: number
): FeatureCollection<Polygon | MultiPolygon> {
    const rows = db
        .query<
            RawFeatureRow & { species_count: number; density: number },
            { $regionCode: number }
        >(
            `SELECT
                f.id,
                f.name,
                f.geo_level,
                f.len_crs,
                f.area_crs,
                f.len_km,
                f.area_km2,
                g.id AS geometry_id,
                g.geometry_type,
                g.coordinates,
                COALESCE(bio.species_count, 0) AS species_count,
                CASE
                    WHEN f.area_km2 > 0 THEN COALESCE(bio.species_count, 0) * 1.0 / f.area_km2
                    ELSE 0
                END AS density
             FROM features f
             JOIN geometries g ON f.id = g.feature_id
             LEFT JOIN (
                 SELECT municipality_id, COUNT(*) AS species_count
                 FROM species_occurrences
                 WHERE status = 'approved'
                 GROUP BY municipality_id
             ) bio ON bio.municipality_id = f.id
             WHERE f.geo_level IN ('Mun', 'City')
               AND f.id / 100000000 = $regionCode`
        )
        .all({ $regionCode: regionCode });

    const fc = rowsToFeatureCollection(rows.map(toJoinedFeatureRow));
    for (let i = 0; i < fc.features.length; i++) {
        const props = fc.features[i].properties as Record<string, unknown>;
        props.species_count = rows[i].species_count;
        props.density = rows[i].density;
    }
    return fc;
}

export function getProvincesByRegion(
    db: Database,
    regionCode: number
): FeatureCollection<Polygon | MultiPolygon> {
    const rows = db
        .query<RawFeatureRow, { $regionCode: number }>(
            `${BASE_PROVINCE_SELECT}
             AND f.id / 100000000 = $regionCode`
        )
        .all({ $regionCode: regionCode });

    return rowsToFeatureCollection(rows.map(toJoinedFeatureRow));
}
