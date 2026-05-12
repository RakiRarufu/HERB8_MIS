import { Database } from "bun:sqlite";
import type { FeatureCollection, Feature, Polygon, MultiPolygon } from "geojson";

interface MunicipalityRow {
    id2: number;
    name2: string;
    nl_name: string | null;
    var_name: string | null;
    type: string;
    eng_type: string;
    province: string;
    region: string;
    id1: number;
    name1: string;
    id0: number;
    iso: string;
    name0: string;
    geometry_type: "Polygon" | "MultiPolygon";
    coordinates: string;
}

function rowToFeature(row: MunicipalityRow): Feature<Polygon | MultiPolygon> {
    return {
        type: "Feature",
        geometry: {
            type: row.geometry_type,
            coordinates: JSON.parse(row.coordinates),
        } as Polygon | MultiPolygon,
        properties: {
            ID_0:      row.id0,
            ISO:       row.iso,
            NAME_0:    row.name0,
            ID_1:      row.id1,
            NAME_1:    row.name1,
            ID_2:      row.id2,
            NAME_2:    row.name2,
            NL_NAME_2: row.nl_name,
            VARNAME_2: row.var_name,
            TYPE_2:    row.type,
            ENGTYPE_2: row.eng_type,
            PROVINCE:  row.province,
            REGION:    row.region,
        },
    };
}

function rowsToFeatureCollection(
    rows: MunicipalityRow[]
): FeatureCollection<Polygon | MultiPolygon> {
    return {
        type: "FeatureCollection",
        features: rows.map(rowToFeature),
    };
}

// Reusable base SELECT — just append WHERE/LIMIT clauses
const BASE_SELECT = `
    SELECT
        m.id          AS id2,
        m.name        AS name2,
        m.nl_name,
        m.var_name,
        m.type,
        m.eng_type,
        m.province,
        m.region,
        p.id          AS id1,
        p.name        AS name1,
        c.id          AS id0,
        c.iso,
        c.name        AS name0,
        g.geometry_type,
        g.coordinates
    FROM municipalities m
    JOIN provinces  p ON p.id = m.province_id
    JOIN countries  c ON c.id = p.country_id
    JOIN geometries g ON g.municipality_id = m.id
`;

interface ProvinceQueryOptions {
    /** Filter by eng_type e.g. "Municipality", "City" */
    engType?: string;
    /** Filter by region name */
    region?: string;
    /** Limit number of results */
    limit?: number;
}

export function getProvinceIds(db: Database): { id: number; name: string }[] {
    return db
        .query<{ id: number; name: string }, []>(`SELECT id, name FROM provinces ORDER BY name`)
        .all();
}

export function getByProvince(
    db: Database,
    provinceId: number,
    options: ProvinceQueryOptions = {}
): FeatureCollection<Polygon | MultiPolygon> {
    const conditions: string[] = ["p.id = $provinceId"];
    const params: Record<string, string | number> = {
        $provinceId: provinceId,
    };

    if (options.engType) {
        conditions.push("m.eng_type = $engType");
        params.$engType = options.engType;
    }

    if (options.region) {
        conditions.push("m.region = $region");
        params.$region = options.region;
    }

    const where = `WHERE ${conditions.join(" AND ")}`;
    const limit = options.limit ? `LIMIT ${options.limit}` : "";

    const rows = db
        .query<MunicipalityRow, typeof params>(
            `${BASE_SELECT} ${where} ORDER BY m.name ${limit}`
        )
        .all(params);

    if (rows.length === 0) {
        console.warn(`No results found for province ID: ${provinceId}`);
    }

    return rowsToFeatureCollection(rows);
}
