// ----- CONSISTS OF FUNCTIONS FOR MAP -----

// Default starting view used by both the atlas and the herb-profile maps.
const DEFAULT_VIEW = { center: [11.6, 124.9], zoom: 8 };

/**
 * Create a Leaflet map with no basemap tiles, no attribution box, hard-walled
 * panning, and a minZoom that matches the regional bounds. Polygons render on
 * the sea-blue canvas defined in `global.css`.
 */
export function createRegionMap(containerId, options = {}) {
    return L.map(containerId, {
        maxBoundsViscosity: 1.0,
        minZoom: 7,
        zoomControl: true,
        attributionControl: false,
        ...options,
    }).setView(DEFAULT_VIEW.center, DEFAULT_VIEW.zoom);
}

/**
 * Lock the map to the bounds of `geoLayer` (Leaflet GeoJSON layer), set
 * minZoom so the user can never zoom out past "full region in view", and snap
 * the camera one notch in from that fitted level.
 */
export function applyRegionConstraints(map, geoLayer) {
    if (!geoLayer || geoLayer.getLayers().length === 0) return;
    const padded = geoLayer.getBounds().pad(0.06);
    map.setMaxBounds(padded);
    const fitZoom = map.getBoundsZoom(padded, false);
    map.setMinZoom(fitZoom);
    map.setView(geoLayer.getBounds().getCenter(), fitZoom + 1);
}

/**
 * Drop a non-interactive divIcon label at each province's bounding-box center
 * so users can read the region without a basemap.
 */
export async function addProvinceLabels(map, regionCode) {
    try {
        const res = await fetch(`/api/regions/${regionCode}/provinces`);
        const data = await res.json();
        for (const f of data.features ?? []) {
            const layer = L.geoJSON(f);
            const center = layer.getBounds().getCenter();
            const icon = L.divIcon({
                className: "province-label",
                html: `<span>${escapeHtml(f.properties.adm2_en)}</span>`,
                iconSize: null,
            });
            L.marker(center, { icon, interactive: false, keyboard: false }).addTo(map);
        }
    } catch (err) {
        console.error("Failed to render province labels", err);
    }
}

function escapeHtml(str) {
    return String(str)
        .replaceAll("&", "&amp;")
        .replaceAll("<", "&lt;")
        .replaceAll(">", "&gt;")
        .replaceAll("\"", "&quot;");
}

// FUNCTION FOR ADDING LEGEND (legacy, kept for any caller that still wants it)
export function addLegend(map) {
    const div = L.DomUtil.create("div", "info legend");
    const grades = [0, 10, 20, 40, 60, 80];

    for (let i = 0; i < grades.length; i++) {
        div.innerHTML +=
            '<i style="background:' +
            getColor(grades[i] + 1) +
            '"></i> ' +
            grades[i] +
            (grades[i + 1] ? "&ndash;" + grades[i + 1] + "<br>" : "+");
    }

    return div;
}

// GETTING COLOR
export function getColor(d) {
    if (d > 80) return "#084081";
    if (d > 60) return "#08a7ac";
    if (d > 40) return "#37be2b";
    if (d > 20) return "#d1d34e";
    if (d > 10) return "#c29b46";
    return "#ddaea8";
}

// ADDING CONTENT TO MAP (returns a geolayer)
export function addToMap(map, filteredData, filterByProv, uniqueSpecCount, filterBySpecies = false) {
    return L.geoJSON(filteredData, {
        style: (feature) => ({
            color: getColor(feature.properties.diversity),
            weight: 1,
            fillOpacity: 0.6,
        }),
        onEachFeature: function (feature, layer) {
            layer.bindPopup(filterBySpecies ? `Species can be found at:<br><strong>${feature.properties.adm3_en}</strong>` : `
                <strong>${filterByProv ? feature.properties.adm2_en : feature.properties.adm3_en}</strong><br>
                Biodiversity Score: <strong>${feature.properties.diversity}</strong><br>
                ${filterByProv ? `Unique Species: <strong>${uniqueSpecCount}</strong>` : ""}
            `);
        },
    }).addTo(map);
}
