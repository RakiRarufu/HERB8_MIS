import { addNav } from "./nav.js";
import { createRegionMap, applyRegionConstraints, addProvinceLabels } from "./map.js";

const REGION_CODE = 8;
const STORAGE_KEYS = {
    muniId: "herb8.atlas.muniId",
    provId: "herb8.atlas.provId",
};

function readStoredId(key) {
    const raw = sessionStorage.getItem(key);
    if (!raw) return null;
    const n = parseInt(raw, 10);
    return Number.isFinite(n) ? n : null;
}

let map = null;
let muniLayer = null;             // L.GeoJSON of every Region VIII muni
let allFeatures = [];             // raw FeatureCollection.features
let layerByMuniId = new Map();    // adm3_psgc -> Leaflet sub-layer
let selectedMuniId = null;

(async function init() {
    const authRes = await fetch("/api/auth/me");
    const authData = authRes.ok ? await authRes.json() : null;
    addNav(authData?.username, authRes.ok ? (authData?.role || "contributor") : "not-auth", "atlas");

    initMap();
    await loadAndRenderMunicipalities();
    await populateProvinceDropdown();
    await addProvinceLabels(map, REGION_CODE);
    populateMunicipalityDropdown();
    setupSidebarToggle();

    // Resolve the initial selection in priority order:
    //   1. ?muni=<psgc>  — explicit deep-link (e.g. from a profile sighting)
    //   2. sessionStorage — restore last muni viewed in this session
    //   3. sessionStorage — restore last province filter in this session
    //   4. default region view
    const params = new URLSearchParams(window.location.search);
    const urlMuni = parseInt(params.get("muni") ?? "", 10);
    const storedMuni = readStoredId(STORAGE_KEYS.muniId);
    const storedProv = readStoredId(STORAGE_KEYS.provId);

    const validMuni = (id) => Number.isFinite(id) && allFeatures.some((f) => f.properties.adm3_psgc === id);
    const validProv = (id) => Number.isFinite(id) && allFeatures.some((f) => String(f.properties.adm2_psgc) === String(id));

    let chosenMuni = null;
    let camerafromUrl = false;

    if (validMuni(urlMuni)) {
        chosenMuni = urlMuni;
        camerafromUrl = true;
    } else if (validMuni(storedMuni)) {
        chosenMuni = storedMuni;
    }

    if (chosenMuni !== null) {
        await selectMunicipality(chosenMuni);
        const layer = layerByMuniId.get(chosenMuni);
        if (layer) {
            // URL-driven flight feels like the dropdown click that brought
            // the user here, so we hold ~1.5 s for everything to settle.
            // A session-restore should be instant — no animation delay.
            const flyOpts = { padding: [24, 24], maxZoom: 12, duration: 0.6 };
            if (camerafromUrl) {
                setTimeout(() => map.flyToBounds(layer.getBounds(), flyOpts), 500);
            } else {
                map.fitBounds(layer.getBounds(), { padding: [24, 24], maxZoom: 12 });
            }
        }
    } else if (validProv(storedProv)) {
        const provSel = document.querySelector("#js-prov-filter");
        provSel.value = String(storedProv);
        applyProvinceFilter(String(storedProv));
        populateMunicipalityDropdown(String(storedProv));
        loadHerbsForCurrentProvince();
    } else {
        showDefaultSidebarState();
    }
})();

// --------------------------------- MAP ---------------------------------- //

function initMap() {
    // No tile layer — the OSM basemap brings roads, ferry lines, sea borders,
    // bathymetry contours etc. that we don't want. We render only the
    // municipality polygons on the flat sea-coloured canvas defined in
    // global.css and label provinces via divIcon markers.
    map = createRegionMap("map");

    map.on("click", (e) => {
        if (!e.originalEvent?.target?.closest?.(".leaflet-interactive")) {
            clearSelection();
        }
    });

    addLegend();
}

function addLegend() {
    const legend = L.control({ position: "bottomright" });
    legend.onAdd = function () {
        const div = L.DomUtil.create("div", "info legend choropleth");
        const buckets = [
            { from: 50, label: "50+" },
            { from: 25, label: "25–49" },
            { from: 10, label: "10–24" },
            { from: 5,  label: "5–9"   },
            { from: 1,  label: "1–4"   },
            { from: 0,  label: "0"     },
        ];
        div.innerHTML = `<strong>Species recorded</strong>` +
            buckets
                .map((b) => `<div class="legend-row"><i style="background:${colorForCount(b.from)}"></i>${b.label}</div>`)
                .join("");
        return div;
    };
    legend.addTo(map);
}

async function loadAndRenderMunicipalities() {
    const res = await fetch(`/api/regions/${REGION_CODE}/municipalities/biodiversity`);
    const data = await res.json();
    allFeatures = data.features ?? [];

    muniLayer = L.geoJSON(data, {
        style: styleForFeature,
        onEachFeature: (feature, layer) => {
            const id = feature.properties.adm3_psgc;
            layerByMuniId.set(id, layer);
            layer.bindTooltip(
                `<strong>${escapeHtml(feature.properties.adm3_en)}</strong><br>${feature.properties.species_count ?? 0} species`,
                { sticky: true, direction: "top", offset: [0, -4] }
            );
            layer.on({
                mouseover: () => {
                    if (id !== selectedMuniId) {
                        layer.setStyle({ weight: 2, color: "#1c3120" });
                        layer.bringToFront();
                    }
                },
                mouseout: () => {
                    if (id !== selectedMuniId) {
                        muniLayer.resetStyle(layer);
                    }
                },
                click: () => selectMunicipality(id, { fromMap: true }),
            });
        },
    }).addTo(map);

    applyRegionConstraints(map, muniLayer);
}

function styleForFeature(feature) {
    const count = feature.properties.species_count ?? 0;
    return {
        fillColor: colorForCount(count),
        color: "#39523d",
        weight: 0.8,
        fillOpacity: 1,
        opacity: 1,
    };
}

function colorForCount(c) {
    if (c >= 50) return "#1C3120";
    if (c >= 25) return "#39523D";
    if (c >= 10) return "#5F9267";
    if (c >= 5)  return "#7BA181";
    if (c >= 1)  return "#B6D6A8";
    // Warm sand for "0 recorded" — visibly distinct from the blue sea.
    return "#ECE0C2";
}

// ---------------------------- SELECTION --------------------------------- //

async function selectMunicipality(muniId, { fromMap = false } = {}) {
    selectedMuniId = muniId;
    sessionStorage.setItem(STORAGE_KEYS.muniId, String(muniId));
    const feat = allFeatures.find((f) => f.properties.adm3_psgc === muniId);
    if (feat) sessionStorage.setItem(STORAGE_KEYS.provId, String(feat.properties.adm2_psgc));

    // Reset style on every layer; highlight the selected one.
    muniLayer.eachLayer((l) => muniLayer.resetStyle(l));
    const layer = layerByMuniId.get(muniId);
    if (layer) {
        layer.setStyle({ color: "#1c3120", weight: 3, fillOpacity: 1 });
        layer.bringToFront();
        if (!fromMap) {
            map.fitBounds(layer.getBounds(), { padding: [24, 24], maxZoom: 11 });
        }
    }

    // Sync the dropdowns. Order matters: figure out the parent province
    // first, snap the province dropdown to it, refilter the muni list to
    // that province (so the clicked muni is actually present as an option),
    // then snap the muni dropdown to the selection.
    const feature = allFeatures.find((f) => f.properties.adm3_psgc === muniId);
    const provSel = document.querySelector("#js-prov-filter");
    const muniSel = document.querySelector("#js-muni-filter");
    if (feature) {
        const provVal = String(feature.properties.adm2_psgc);
        if (provSel.value !== provVal) {
            provSel.value = provVal;
            populateMunicipalityDropdown(provVal);
        }
    }
    if (muniSel.value !== String(muniId)) muniSel.value = String(muniId);

    await loadHerbsForMunicipality(muniId);
}

function clearSelection() {
    selectedMuniId = null;
    sessionStorage.removeItem(STORAGE_KEYS.muniId);
    if (muniLayer) muniLayer.eachLayer((l) => muniLayer.resetStyle(l));
    document.querySelector("#js-muni-filter").value = "";
    // Show whichever scope the province dropdown is currently set to —
    // either a specific province's herb list or the whole region's.
    loadHerbsForCurrentProvince();
}

async function loadHerbsForMunicipality(muniId) {
    const feature = allFeatures.find((f) => f.properties.adm3_psgc === muniId);
    const muniName = feature?.properties.adm3_en ?? "Selected municipality";
    setSidebarHeading(`Herbs in ${muniName}`);

    try {
        const res = await fetch(`/api/municipalities/${muniId}/species`);
        const species = await res.json();
        renderHerbList(species);
    } catch (err) {
        console.error("Failed to load species for muni", muniId, err);
        renderHerbList([]);
    }
}

// Aggregate herb list for a set of municipalities — used for "All provinces"
// (every muni in Region VIII) and for a single province (its munis only).
async function loadHerbsForArea(label, muniIds) {
    setSidebarHeading(`Herbs in ${label}`);
    if (muniIds.length === 0) {
        renderHerbList([]);
        return;
    }
    try {
        const res = await fetch("/api/aggregate", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ municipalities: muniIds }),
        });
        const data = await res.json();
        renderHerbList(data.species ?? []);
    } catch (err) {
        console.error("Failed to load species for area", label, err);
        renderHerbList([]);
    }
}

function loadHerbsForCurrentProvince() {
    const provId = document.querySelector("#js-prov-filter").value;
    if (!provId) {
        const all = allFeatures.map((f) => f.properties.adm3_psgc);
        return loadHerbsForArea("Region VIII", all);
    }
    const provFeature = allFeatures.find(
        (f) => String(f.properties.adm2_psgc) === String(provId)
    );
    const provName = provFeature?.properties.adm2_en
        || document.querySelector(`#js-prov-filter option[value="${provId}"]`)?.textContent
        || "this province";
    const munis = allFeatures
        .filter((f) => String(f.properties.adm2_psgc) === String(provId))
        .map((f) => f.properties.adm3_psgc);
    return loadHerbsForArea(provName, munis);
}

function renderHerbList(species) {
    const summary = document.querySelector("#results-summary");
    const list = document.querySelector("#herb-list");
    list.innerHTML = "";

    if (!species || species.length === 0) {
        summary.style.display = "block";
        summary.textContent = "No herbs have been recorded here yet.";
        list.style.display = "none";
        return;
    }

    summary.style.display = "none";
    list.style.display = "block";

    const sorted = species.slice().sort((a, b) => {
        const an = ((primaryLocalName(a) || a.scientific_name) ?? "").toLowerCase();
        const bn = ((primaryLocalName(b) || b.scientific_name) ?? "").toLowerCase();
        return an.localeCompare(bn);
    });

    for (const sp of sorted) {
        const li = document.createElement("li");
        const a = document.createElement("a");
        const local = primaryLocalName(sp);
        const sci = sp.scientific_name || "";
        a.textContent = local ? `${local} (${sci})` : sci;
        a.href = `profile.html?id=${sp.id}`;
        li.append(a);
        list.append(li);
    }
}

function localNamesFor(species) {
    if (Array.isArray(species?.local_names)) {
        return species.local_names.map((name) => String(name).trim()).filter(Boolean);
    }
    return String(species?.local_name ?? "")
        .split(",")
        .map((name) => name.trim())
        .filter(Boolean);
}

function primaryLocalName(species) {
    return localNamesFor(species)[0] || "";
}

function setSidebarHeading(text) {
    const h = document.querySelector("#results h3");
    if (h) h.textContent = text;
}

function showDefaultSidebarState() {
    // Default = show every herb recorded in Region VIII. Updated as soon as
    // the user picks a province / municipality.
    return loadHerbsForCurrentProvince();
}

function escapeHtml(str) {
    return String(str)
        .replaceAll("&", "&amp;")
        .replaceAll("<", "&lt;")
        .replaceAll(">", "&gt;")
        .replaceAll("\"", "&quot;");
}

// ----------------------------- DROPDOWNS -------------------------------- //

async function populateProvinceDropdown() {
    const sel = document.querySelector("#js-prov-filter");
    sel.innerHTML = "";
    sel.append(new Option("All provinces", "", true, true));

    const res = await fetch(`/api/regions/${REGION_CODE}/provinces`);
    const data = await res.json();
    const sorted = (data.features ?? []).slice().sort(
        (a, b) => (a.properties.adm2_en || "").localeCompare(b.properties.adm2_en || "")
    );
    for (const f of sorted) {
        sel.append(new Option(f.properties.adm2_en, f.properties.adm2_psgc));
    }

    sel.addEventListener("change", () => {
        const provId = sel.value;
        if (provId) sessionStorage.setItem(STORAGE_KEYS.provId, provId);
        else sessionStorage.removeItem(STORAGE_KEYS.provId);
        applyProvinceFilter(provId);
        populateMunicipalityDropdown(provId);
        // If a specific muni is still selected and stays in scope, keep its
        // herb list. Otherwise show the herbs for the new province / region.
        if (selectedMuniId) {
            const stillInScope = !provId
                || allFeatures.some(
                    (f) =>
                        f.properties.adm3_psgc === selectedMuniId
                        && String(f.properties.adm2_psgc) === String(provId)
                );
            if (!stillInScope) {
                selectedMuniId = null;
                sessionStorage.removeItem(STORAGE_KEYS.muniId);
                if (muniLayer) muniLayer.eachLayer((l) => muniLayer.resetStyle(l));
                document.querySelector("#js-muni-filter").value = "";
                loadHerbsForCurrentProvince();
            }
        } else {
            loadHerbsForCurrentProvince();
        }
    });
}

function populateMunicipalityDropdown(provId = "") {
    const sel = document.querySelector("#js-muni-filter");
    sel.innerHTML = "";
    sel.append(new Option(provId ? "All in province" : "All municipalities", "", true, true));

    const filtered = allFeatures
        .filter((f) => !provId || String(f.properties.adm2_psgc) === String(provId))
        .slice()
        .sort((a, b) => (a.properties.adm3_en || "").localeCompare(b.properties.adm3_en || ""));

    for (const f of filtered) {
        sel.append(new Option(f.properties.adm3_en, f.properties.adm3_psgc));
    }

    // Re-bind change handler each time we rebuild the list.
    sel.onchange = () => {
        if (sel.value) selectMunicipality(parseInt(sel.value, 10));
        else clearSelection();
    };
}

function applyProvinceFilter(provId) {
    if (!muniLayer) return;

    // Keep every polygon at its normal choropleth styling — selecting a
    // province only changes the camera and the muni dropdown contents,
    // never the visibility of out-of-province munis.
    muniLayer.eachLayer((l) => muniLayer.resetStyle(l));

    if (provId) {
        const layers = allFeatures
            .filter((f) => String(f.properties.adm2_psgc) === String(provId))
            .map((f) => layerByMuniId.get(f.properties.adm3_psgc))
            .filter(Boolean);
        if (layers.length > 0) {
            const group = L.featureGroup(layers);
            map.fitBounds(group.getBounds(), { padding: [24, 24] });
        }
    } else {
        map.fitBounds(muniLayer.getBounds(), { padding: [16, 16] });
    }

    // Re-apply the selection highlight if a muni was already selected.
    if (selectedMuniId) {
        const layer = layerByMuniId.get(selectedMuniId);
        if (layer) {
            layer.setStyle({ color: "#1c3120", weight: 3, fillOpacity: 1 });
            layer.bringToFront();
        }
    }
}

// --------------------------- SIDEBAR TOGGLE ----------------------------- //

function setupSidebarToggle() {
    const refreshMap = () => {
        setTimeout(() => map?.invalidateSize(), 250);
    };
    const sidebar = document.querySelector("#sidebar");
    const openButton = document.querySelector("#js-open-sidebar");
    if (window.matchMedia("(max-width: 760px)").matches) {
        sidebar.classList.add("closed");
        openButton.style.display = "block";
    }
    document.querySelector("#js-open-sidebar").addEventListener("click", () => {
        sidebar.classList.remove("closed");
        openButton.style.display = "none";
        refreshMap();
    });
    document.querySelector("#js-close-sidebar").addEventListener("click", () => {
        sidebar.classList.add("closed");
        openButton.style.display = "block";
        refreshMap();
    });
}
