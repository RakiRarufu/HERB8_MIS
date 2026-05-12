import { addNav } from "./nav.js";
import { createRegionMap, applyRegionConstraints, addProvinceLabels } from "./map.js";
import { fetchJson, getAuthState } from "./utils.js";

const REGION_CODE = 8;

let map = null,
    speciesData = null,
    genusData = null,
    familyData = null,
    provData = null;
let distributionLayer = null;
let labelsRendered = false;
const speciesDetailsCache = new Map();
 
(async function init() {
    const auth = await getAuthState();
    addNav(auth.user?.username, auth.role, "insights");

    map = createRegionMap("map");

    const [species, genera, families, provinces] = await Promise.all([
        fetchJson(`/api/species?limit=1000`),
        fetchJson(`/api/species/genera`),
        fetchJson(`/api/species/families`),
        fetchJson(`/api/regions/${REGION_CODE}/provinces`)
    ]); 

    speciesData = species;
    genusData = genera;
    familyData = families;
    provData = provinces;

    initSpeciesSummary();
    initMunicipalityComparison();
    initAnalysis();
})();

// ==== SPECIES SUMMARY ====
async function initSpeciesSummary() {
    const totalEl = document.getElementById("tot-specie-num");
    const titleEl = document.getElementById("specie-summary");
    const titleText = "Species Summary";

    totalEl.textContent = "NA";
    setLoading(titleEl, true, titleText);

    const count = { leyte: 0, samar: 0, biliran: 0, total: 0 };

    const results = await Promise.all(
        speciesData.map(species => getSpeciesDetails(species.id))
    );

    for (const data of results) {
        for (const { municipality_id } of data.municipalities) {
            const province = getMuniProvince(municipality_id);

            const key =
                (province === "Leyte" || province === "Southern Leyte") ? "leyte" :
                (province === "Biliran") ? "biliran" :
                "samar";

            count[key]++;
            count.total++;
        }
    }

    // avoid divide-by-zero
    if (count.total === 0) {
        totalEl.textContent = speciesData.length || "NA";
        setLoading(titleEl, false, titleText);
        return;
    }

    const percent = (value, total) => Math.round((value / total) * 100);

    setProvinceDistribution("leyte", percent(count.leyte, count.total));
    setProvinceDistribution("samar", percent(count.samar, count.total));
    setProvinceDistribution("biliran", percent(count.biliran, count.total));

    totalEl.textContent = speciesData.length || "NA";
    setLoading(titleEl, false, titleText);
}

function getMuniProvince(muniId) {
    const provId = String(muniId).slice(0, 4) + "00000";

    const feature = provData.features.find(f =>
        String(f.properties.adm2_psgc) === provId
    );

    return feature?.properties.adm2_en || "";
}

function setProvinceDistribution(prov, provDistrib) {
    document.getElementById(`${prov}-bar`).style.width=`${provDistrib}%`;
    document.getElementById(`${prov}-percentage`).textContent=`${provDistrib}%`;
}

// ==== MUNICIPALITY COMPARISON =====
async function initMunicipalityComparison() {
    const titleEl = document.getElementById("muni-comp");
    const muniAFilter = document.getElementById("muni-a");
    const muniBFilter = document.getElementById("muni-b");
    const titleText = "Municipality Comparison";

    setLoading(titleEl, true, titleText);

    const res = await fetch(`/api/regions/${REGION_CODE}/municipalities/biodiversity`);
    const muniData = await res.json();

    loadMuniOptions(muniAFilter, muniData);
    loadMuniOptions(muniBFilter, muniData);

    const handleChange = async (isA) => {
        setLoading(titleEl, true, titleText);

        filterAction(muniAFilter, muniBFilter, isA);
        await updatePieChart(muniData, muniAFilter.value, muniBFilter.value);

        setLoading(titleEl, false, titleText);
    };

    muniAFilter.addEventListener("change", () => handleChange(true));
    muniBFilter.addEventListener("change", () => handleChange(false));

    await updatePieChart(muniData, muniAFilter.value, muniBFilter.value);
    setLoading(titleEl, false, titleText);
}

function setLoading(el, isLoading, title) {
    el.textContent = isLoading
        ? `${title} (Loading...)`
        : title;
}

function loadMuniOptions(filter, muniData) {
    for (const { properties } of muniData.features) {
        const option = new Option(
            properties.adm3_en,
            properties.adm3_psgc
        );
        filter.append(option);
    }
}

function filterAction(filterA, filterB, isFilterA) {
    if (!filterA.value || filterA.value !== filterB.value) return;

    (isFilterA ? filterA : filterB).value = "";

    printError(`Please select a different Municipality ${isFilterA ? 'A' : 'B'}.`);
}

async function updatePieChart(muniData, muniA, muniB) {
    const container = document.querySelector(".piechart");

    container.innerHTML = "";

    if (!muniA || !muniB) {
        container.innerHTML = `
            <p style="font-size:12px; color:#39523D;">
                Select Municipality A & B
            </p>
        `;
        return;
    }

    const getFeature = (id) =>
        muniData.features.find(
            f => String(f.properties.adm3_psgc) === id
        );

    const a = getFeature(muniA)?.properties.species_count ?? 0;
    const b = getFeature(muniB)?.properties.species_count ?? 0;

    const nameA = getFeature(muniA)?.properties.adm3_en ?? "A";
    const nameB = getFeature(muniB)?.properties.adm3_en ?? "B";

    const total = a + b;
    const diff = Math.abs(a - b);

    const percentA = total ? Math.round((a / total) * 100) : 0;
    const percentB = 100 - percentA;

    container.innerHTML = `
        <div style="width:100%; font-size:12px; color:#39523D;">

            <!-- Side-by-side stats -->
            <div style="display:flex; justify-content:space-between; margin-bottom:10px;">
                <div style="text-align:left;">
                    <strong>${nameA}</strong>
                    <div>${a} species</div>
                </div>
                <div style="text-align:right;">
                    <strong>${nameB}</strong>
                    <div>${b} species</div>
                </div>
            </div>

            <!-- Horizontal bars -->
            <div style="display:flex; height:10px; border-radius:6px; overflow:hidden;">
                <div style="
                    width:${percentA}%;
                    background:#39523D;
                "></div>
                <div style="
                    width:${percentB}%;
                    background:#5F9267;
                "></div>
            </div>

            <!-- Labels under bar -->
            <div style="display:flex; justify-content:space-between; font-size:10px; margin-top:5px;">
                <span>${percentA}%</span>
                <span>${percentB}%</span>
            </div>

            <!-- Difference insight -->
            <div style="margin-top:10px; font-size:11px; text-align:center; color:#39523DC9;">
                ${diff === 0
        ? "Both municipalities have equal biodiversity"
        : `${diff} species difference between ${nameA} and ${nameB}`
    }
            </div>
        </div>
    `;
}

function printError(content) {
    const el = document.getElementById("error");

    el.style.display = "block";
    el.textContent = content;

    setTimeout(() => {
        el.style.display = "none";
        el.textContent = "";
    }, 3000);
}

// ==== ANALYSIS ====
async function initAnalysis() {
    const titleEl = document.getElementById("analysis");
    const descEl = document.getElementById("analysis-desc");
    const sortFilter = document.getElementById("sort-filter");
    const radios = document.querySelectorAll('input[name="sort"]');
    const titleText = "Analysis";
    setLoading(titleEl, true, titleText);

    let selectedSort = document.querySelector('input[name="sort"]:checked')?.value;
    if (!selectedSort) return;

    loadOptions(sortFilter, selectedSort);
    updateDescription(descEl, selectedSort);

    radios.forEach(radio => {
        radio.addEventListener("change", e => {
            const value = e.target.value;
            loadOptions(sortFilter, value);
            updateDescription(descEl, value);
        });
    });

    sortFilter.addEventListener("change", async e => {
        setLoading(titleEl, true, titleText);

        const selected = document.querySelector('input[name="sort"]:checked')?.value;
        await updateBarGraph(selected, e.target.value);

        setLoading(titleEl, false, titleText);
    });

    setLoading(titleEl, false, titleText);
}

function updateDescription(el, type) {
    const label =
        type === "species" ? "species" :
        type === "genus" ? "genera" :
        "families";

    el.textContent = `Displays the ${label} count in comparison with the top 3 ${label} in the region.`;
}

function loadOptions(select, type) {
    select.innerHTML = "";

    const config = {
        species: {
            data: speciesData,
            label: "scientific_name",
            value: "id",
            placeholder: "Select a Species"
        },
        genus: {
            data: genusData,
            label: "genus",
            value: "genus",
            placeholder: "Select a Genus"
        },
        family: {
            data: familyData,
            label: "family",
            value: "family",
            placeholder: "Select a Family"
        }
    };

    const { data, label, value, placeholder } = config[type];

    select.append(new Option(placeholder, ""));

    for (const item of data) {
        select.append(new Option(item[label], item[value]));
    }
}

const getTop3 = {
    species: () => speciesData
        .slice()
        .sort((a, b) => b.occurrence_count - a.occurrence_count)
        .slice(0, 3)
        .map(s => s.id),

    genus: () => genusData
        .slice()
        .sort((a, b) => b.count - a.count)
        .slice(0, 3)
        .map(g => g.genus),

    family: () => familyData
        .slice()
        .sort((a, b) => b.count - a.count)
        .slice(0, 3)
        .map(f => f.family)
};

async function updateBarGraph(selectedSort, value) {
    if (!selectedSort || !value) {
        clearAnalysisGraphs();
        clearDistributionLayer();
        return;
    }

    const provinces = ['leyte', 'samar', 'biliran'];
    const placements = ['main', 'first', 'second', 'third'];

    const count = Object.fromEntries(
        provinces.map(p => [p, Object.fromEntries(placements.map(pl => [pl, 0]))])
    );

    const items = [value, ...getTop3[selectedSort]()];
    const names = [];

    const groupedSpecies = items.map(item => {
        if (selectedSort === "species") return [{ id: item }];

        return speciesData.filter(s =>
            selectedSort === "genus"
                ? s.genus === item
                : s.family === item
        );
    });

    const allSpecies = groupedSpecies.flat();
    const responses = await Promise.all(
        allSpecies.map(s => getSpeciesDetails(s.id))
    );

    let index = 0;

    for (let i = 0; i < groupedSpecies.length; i++) {
        const seen = new Set();

        for (let j = 0; j < groupedSpecies[i].length; j++) {
            const data = responses[index++];

            if (!names[i]) {
                names[i] = selectedSort === "species" ? data.scientific_name : items[i];
            }

            for (const { municipality_id } of data.municipalities) {
                if (seen.has(municipality_id)) continue;
                seen.add(municipality_id);

                const province = getMuniProvince(municipality_id);

                const key =
                    (province === "Leyte" || province === "Southern Leyte") ? "leyte" :
                    (province === "Biliran") ? "biliran" :
                    "samar";

                count[key][placements[i]]++;
            }
        }
    }

    setAnalysisGraphs(count, provinces, placements, names);
    renderSpeciesDistribution(selectedSort, value);
}

function clearAnalysisGraphs() {
    ['leyte', 'samar', 'biliran'].forEach(prov => {
        ['main', 'first', 'second', 'third'].forEach(place => {
            const el = document.getElementById(`${place}-${prov}`);
            if (el) {
                el.style.height = "0";
                el.removeAttribute("title");
            }
        });
    });
}

function setAnalysisGraphs(count, provinces, placements, names) {
    provinces.forEach(prov => {
        placements.forEach((place, i) => {
            const el = document.getElementById(`${place}-${prov}`);

            const val = count[prov][place];

            el.style.height = `${val * 10}px`;
            el.title = `${names[i]} (${val})`;
            el.firstChild.textContent = names[i];
        });
    });
}

async function renderSpeciesDistribution(selectedSort, value) {
    try {
        const muniData = await fetchJson(`/api/regions/${REGION_CODE}/municipalities`);

        let speciesList = [];

        if (selectedSort === "species") {
            speciesList = [{ id: value }];
        } else if (selectedSort === "genus") {
            speciesList = speciesData.filter(s => s.genus === value);
        } else {
            speciesList = speciesData.filter(s => s.family === value);
        }

        const occurrenceIds = new Set();

        for (const species of speciesList) {
            const data = await getSpeciesDetails(species.id);

            for (const m of data.municipalities ?? []) {
                occurrenceIds.add(m.municipality_id);
            }
        }

        clearDistributionLayer();
        distributionLayer = L.geoJSON(muniData, {
            style: (feature) => {
                const hasSpecies = occurrenceIds.has(feature.properties.adm3_psgc);
                return {
                    fillColor: hasSpecies ? "#39523D" : "#ECE0C2",
                    color: "#39523d",
                    weight: 0.8,
                    fillOpacity: 1,
                    opacity: 1,
                };
            },
            onEachFeature: (feature, layer) => {
                const hasSpecies = occurrenceIds.has(feature.properties.adm3_psgc);
                layer.bindTooltip(
                    hasSpecies
                        ? `<strong>${feature.properties.adm3_en}</strong><br>Recorded here`
                        : `<strong>${feature.properties.adm3_en}</strong>`,
                    { sticky: true, direction: "top", offset: [0, -4] }
                );
            },
        }).addTo(map);

        applyRegionConstraints(map, distributionLayer);
        if (!labelsRendered) {
            await addProvinceLabels(map, REGION_CODE);
            labelsRendered = true;
        }

    } catch (err) {
        console.error("Error loading distribution:", err);
    }
}

function clearDistributionLayer() {
    if (distributionLayer) {
        map.removeLayer(distributionLayer);
        distributionLayer = null;
    }
}

async function getSpeciesDetails(id) {
    const key = String(id);
    if (!speciesDetailsCache.has(key)) {
        speciesDetailsCache.set(key, fetchJson(`/api/species/${encodeURIComponent(key)}`));
    }
    return speciesDetailsCache.get(key);
}
