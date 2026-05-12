# Dataset and Seeding Sources

HERB8 seeds its SQLite database through `scripts/seed.ts`. The seed pipeline
combines local Philippine administrative boundary GeoJSON files with plant
occurrence, taxonomy, vernacular-name, and image data from public biodiversity
APIs.

Run the full pipeline with:

```sh
bun run seed:reset
```

Run a single step with:

```sh
bun run seed -- --only=<step-id>
```

## Seed Pipeline

`scripts/seed.ts` runs these steps in order:

| Step | Script | Source |
| --- | --- | --- |
| `setup` | `scripts/setup-db.ts` | Creates/migrates local SQLite tables. |
| `geo` | `scripts/import-data.ts` | Local `philippines-json-maps` GeoJSON files. |
| `herbolario` | `scripts/import-herbolario.ts` | Herbolario Darwin Core Archive download. |
| `discovery` | `scripts/import-gbif-discovery.ts` | GBIF species and occurrence APIs. |
| `occurrences` | `scripts/import-gbif-region8.ts` | GBIF species and occurrence APIs. |
| `vernacular` | `scripts/import-vernacular-names.ts` | GBIF vernacular-name API. |
| `images` | `scripts/import-species-images.ts` | iNaturalist taxa API. |
| `dedupe` | `scripts/dedupe-species.ts` | Local cleanup of seeded species rows. |

## Geographic Boundary Dataset

Administrative boundaries come from:

- Repository: `https://github.com/faeldon/philippines-json-maps`
- Local path used by the importer: `philippines-json-maps/`
- Primary dataset year: `2023`
- Format used: GeoJSON, high resolution (`hires`)

`scripts/import-data.ts` imports every `.json` file from:

```text
philippines-json-maps/2023/geojson/country/hires/
philippines-json-maps/2023/geojson/regions/hires/
philippines-json-maps/2023/geojson/provdists/hires/
philippines-json-maps/2023/geojson/municities/hires/
```

These files populate:

- `features`: administrative feature metadata.
- `geometries`: GeoJSON polygon or multipolygon coordinates serialized as JSON.

Every feature is keyed by PSGC (Philippine Standard Geographic Code). The app
uses the 2023 PSGC layout stored as integers:

```text
RR PPP MM BBB

RR  = Region
PPP = Province / district
MM  = Municipality / city
BBB = Barangay
```

The Region VIII code used throughout the seed scripts is `8`, with full region
PSGC `800000000`.

### Tacloban Fallback

Tacloban City (`803747000`) is missing from the 2023 high-resolution
municipality dataset used here. The importer patches it from the 2019
Philippines JSON Maps dataset:

```text
philippines-json-maps/2019/geojson/municties/hires/municities-province-ph083700000.0.1.json
```

The patch re-keys Tacloban to the 2023 PSGC scheme, assigns it to Leyte
(`803700000`) and Region VIII (`800000000`), and estimates area/perimeter from
the fallback geometry.

## Herbolario Dataset

The base biodiversity seed comes from the Herbolario v.1 Darwin Core Archive:

- Download URL: `https://ipt.pensoft.net/archive.do?r=herbolariodata`
- GBIF DOI: `10.15468/hj76g7`
- License noted in the importer: `CC BY-NC 4.0`
- Attribution noted in the importer: Tanalgo et al., University of Southern Mindanao
- Local cache/extract path: `data/herbolario/`
- Main file read by the importer: `data/herbolario/occurrence.txt`

`scripts/import-herbolario.ts` downloads and extracts the archive if
`occurrence.txt` is not already present. It reads Darwin Core occurrence rows,
using these fields when available:

- `scientificName` or `acceptedScientificName`
- `genus`
- `family`
- `vernacularName`
- `decimalLatitude`
- `decimalLongitude`

Only records with valid coordinates, genus, and family are considered. Each
coordinate is point-in-polygon matched against Region VIII municipality/city
geometries already loaded from the GeoJSON seed. Matched records are inserted
as approved rows in:

- `species`
- `species_local_names`
- `species_occurrences`

The Herbolario step clears existing `species`, `species_local_names`, and
`species_occurrences` rows before importing its base dataset.

## GBIF APIs

GBIF is used for three seed tasks: discovering additional herb/spice species,
enriching occurrences for all approved species, and backfilling vernacular
names.

Base URL:

```text
https://api.gbif.org/v1
```

### Species Discovery

Script: `scripts/import-gbif-discovery.ts`

This step searches GBIF for additional Region VIII species in a curated
herb/spice scope. It first resolves a GBIF taxon key:

```text
GET /species/match?kingdom=Plantae&rank=<GENUS|FAMILY>&strict=false&name=<name>
```

Then it fetches occurrences:

```text
GET /occurrence/search?taxonKey=<taxonKey>&kingdomKey=6&country=PH&hasCoordinate=true&hasGeospatialIssue=false&decimalLatitude=9.5,13.0&decimalLongitude=123.5,126.5&limit=300&offset=<offset>
```

The bounding box covers Eastern Visayas broadly:

```text
latitude:  9.5 to 13.0
longitude: 123.5 to 126.5
```

Each occurrence is then point-in-polygon matched against actual Region VIII
municipality/city geometries. Records outside a municipality/city polygon are
dropped.

Curated genera:

```text
Acorus, Allium, Anethum, Apium, Artemisia, Bixa, Capsicum, Carum,
Centella, Cinnamomum, Citrus, Clerodendrum, Coleus, Coriandrum, Crocus,
Cuminum, Curcuma, Cymbopogon, Etlingera, Foeniculum, Hyptis, Justicia,
Kaempferia, Lantana, Laurus, Lavandula, Mentha, Moringa, Murraya,
Myristica, Nigella, Ocimum, Origanum, Pandanus, Peperomia, Petroselinum,
Pimenta, Pimpinella, Piper, Pogostemon, Premna, Rosmarinus, Salvia,
Sesamum, Syzygium, Tagetes, Thymus, Tinospora, Trigonella, Vanilla,
Vitex, Zingiber
```

Curated families:

```text
Lamiaceae, Zingiberaceae, Piperaceae, Apiaceae, Lauraceae, Acoraceae,
Pedaliaceae, Bixaceae
```

Cache paths:

- Taxon-match cache: `data/vernacular-cache/match_<taxon>_<rank>.json`
- Occurrence cache: `data/gbif-discovery-cache/`

### Occurrence Enrichment

Script: `scripts/import-gbif-region8.ts`

This step enriches every approved species already in the database with
additional GBIF occurrences in the same Region VIII bounding box.

It resolves each species:

```text
GET /species/match?kingdom=Plantae&strict=false&name=<scientificName>
```

Then it fetches occurrences:

```text
GET /occurrence/search?taxonKey=<usageKey>&country=PH&hasCoordinate=true&hasGeospatialIssue=false&decimalLatitude=9.5,13.0&decimalLongitude=123.5,126.5&limit=300&offset=<offset>
```

The importer stores one approved `species_occurrences` row per
species/municipality pair. Duplicate species/municipality rows are ignored by
the database constraint.

Cache paths:

- Taxon-match cache: `data/vernacular-cache/match_<scientificName>.json`
- Occurrence cache: `data/gbif-region8-cache/<usageKey>.json`

### Vernacular Names

Script: `scripts/import-vernacular-names.ts`

This step fills ordered local-name entries from GBIF. It resolves each species
with the same species match endpoint, then fetches vernacular names:

```text
GET /species/<usageKey>/vernacularNames?limit=100&offset=<offset>
```

Allowed language tags:

```text
Waray (`war`), Cebuano (`ceb`), Tagalog (`tgl`), English (`eng`). Names without
one of these GBIF language tags are not stored. The first stored name is
mirrored to `species.local_name` as the primary display name.
```

Cache paths:

- `data/vernacular-cache/match_<scientificName>.json`
- `data/vernacular-cache/vernaculars_<usageKey>.json`

## iNaturalist API

Species images are backfilled from iNaturalist.

Script: `scripts/import-species-images.ts`

Base URL:

```text
https://api.inaturalist.org/v1
```

Endpoint:

```text
GET /taxa?q=<canonicalBinomial>&rank=species&per_page=1
```

The script converts authored names such as `Carica papaya L.` to the bare
binomial `Carica papaya` before searching. If iNaturalist returns a
`default_photo`, the importer stores:

- `species.image_url`: `default_photo.medium_url`, falling back to
  `default_photo.url`
- `species.image_attribution`: `default_photo.attribution`

Cache path:

```text
data/image-cache/<scientificName>.json
```

## Local Seed Caches

The current repository includes local seed artifacts under `data/`:

```text
data/herbolario/
data/gbif-discovery-cache/
data/gbif-region8-cache/
data/vernacular-cache/
data/image-cache/
```

These caches let repeated seed runs avoid downloading the Herbolario archive
again and avoid re-querying GBIF/iNaturalist unless `--force` is passed through
the seed command.

The `data/municipalities/` files are present in the workspace, but they are not
referenced by the current `scripts/seed.ts` pipeline. Current geographic seeding
uses `philippines-json-maps/` directly.

## Filtering and Normalization

The seed pipeline applies these important transformations:

- Region filtering uses point-in-polygon checks against loaded Region VIII
  municipality/city geometries, not just the GBIF bounding box.
- GBIF occurrence imports require coordinates and reject geospatial issues.
- Species discovery keeps only species/subspecies/variety-level GBIF records
  with genus and family data.
- `INSERT OR IGNORE` and the unique `(species_id, municipality_id)` constraint
  keep occurrence imports idempotent.
- `scripts/dedupe-species.ts` merges species rows that differ only by botanical
  author citation and then normalizes surviving species names to canonical
  binomials.
