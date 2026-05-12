import { addNav } from "./nav.js";
import { createRegionMap, applyRegionConstraints, addProvinceLabels } from "./map.js";
import { fetchJson, getAuthState } from "./utils.js";

const REGION_CODE = 8;

const auth = await getAuthState();
addNav(auth.user?.username, auth.role, "profile");

const map = createRegionMap("map");
let provinceDataPromise = null;

const STORAGE_KEY_SPECIES = "herb8.profile.speciesId";
const params = new URLSearchParams(window.location.search);
let speciesId = params.get("id");
if (speciesId) {
    // Remember this species for the rest of the session.
    sessionStorage.setItem(STORAGE_KEY_SPECIES, speciesId);
} else {
    // No id in the URL — fall back to the last species opened in this session.
    speciesId = sessionStorage.getItem(STORAGE_KEY_SPECIES);
    if (speciesId) {
        const u = new URL(window.location.href);
        u.searchParams.set("id", speciesId);
        history.replaceState({}, "", u);
    }
}

if (speciesId) {
    renderSpeciesDistribution(map, REGION_CODE, speciesId);
    loadHerbProfile(speciesId);
    loadHerbRecipeList(speciesId);
} else {
    showProfileEmpty("No herb selected", "Search for a herb or choose one from the atlas to view its profile.");
}

function setText(id, value) {
    const element = document.getElementById(id);
    if (element) element.textContent = value;
}

function fieldOrFallback(value, fallback) {
    return value && String(value).trim() ? value : fallback;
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

async function renderSpeciesDistribution(map, regionCode, speciesId) {
    try {
        const [muniData, speciesData] = await Promise.all([
            fetchJson(`/api/regions/${regionCode}/municipalities`),
            fetchJson(`/api/species/${speciesId}`),
        ]);

        const occurrenceIds = new Set(
            (speciesData.municipalities ?? []).map((m) => m.municipality_id)
        );

        const muniLayer = L.geoJSON(muniData, {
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

        applyRegionConstraints(map, muniLayer);
        await addProvinceLabels(map, regionCode);

    } catch (err) {
        if (err.status !== 404) {
            console.error("Error loading species distribution:", err);
        }
    }
}

// ==== LOAD HERB PROFILE ====
async function loadHerbProfile(speciesId) {
    let data;
    try {
        data = await fetchJson(`/api/species/${speciesId}`);
    } catch (err) {
        if (err.status !== 404) {
            console.error("Error loading herb profile:", err);
        }
        showProfileEmpty(
            err.status === 404 ? "Herb not found" : "Could not load herb",
            err.status === 404
                ? "The selected herb may have been removed or is still pending review."
                : "Please try again from the atlas or search."
        );
        return;
    }

    // BASIC INFO
    document.getElementById("herb-name").textContent = data.scientific_name || "Unknown";
    const localNames = localNamesFor(data);
    const primaryLocalName = localNames[0] || "";
    const localNamesDisplay = localNames.length ? localNames.join(", ") : "No common name";
    const commonNameIcon = document.createElement("iconify-icon");
    commonNameIcon.setAttribute("icon", "mdi:leaf");
    commonNameIcon.className = "leaf-icon";
    document.getElementById("common-name-display").replaceChildren(
        commonNameIcon,
        document.createTextNode(primaryLocalName || "No common name")
    );
    
    // HERB IMAGE (sourced from iNaturalist via the image import step)
    const imgContainer = document.getElementById("herb-image-container");
    const imgEl = document.getElementById("herb-img");
    const attrEl = document.getElementById("herb-img-attribution");
    imgEl.onerror = () => {
        imgContainer.classList.remove("is-loading");
        imgContainer.classList.add("no-image");
        imgEl.removeAttribute("src");
    };
    imgEl.onload = () => {
        imgContainer.classList.remove("is-loading");
        imgContainer.classList.remove("no-image");
    };
    if (data.image_url) {
        imgEl.alt = `${data.scientific_name || "Herb"} photo`;
        imgContainer.classList.remove("no-image");
        imgContainer.classList.add("is-loading");
        attrEl.textContent = data.image_attribution || "";
        imgEl.src = data.image_url;
        // If the browser already has it cached, onload may not fire — handle that.
        if (imgEl.complete && imgEl.naturalWidth > 0) {
            imgContainer.classList.remove("is-loading");
        }
    } else {
        imgContainer.classList.remove("is-loading");
        imgContainer.classList.add("no-image");
        attrEl.textContent = "";
    }
    
    // DETAILS GRID
    document.getElementById("common-name").textContent = localNames.length ? localNamesDisplay : "None";
    document.getElementById("family").textContent = data.family || "None";
    document.getElementById("genus").textContent = data.genus || "None";
    setText(
        "plant-description-profile",
        fieldOrFallback(data.plant_description, "No plant description available.")
    );
    setText(
        "propagation-profile",
        fieldOrFallback(data.propagation, "No propagation details available.")
    );
    setText(
        "culinary-uses-profile",
        fieldOrFallback(data.culinary_uses || data.documented_use, "No culinary uses available.")
    );

    const addLocationLink = document.getElementById("add-location-link");
    if (addLocationLink) {
        addLocationLink.href = `contribute.html?tab=add-location&species=${encodeURIComponent(data.id ?? speciesId)}`;
        addLocationLink.setAttribute(
            "aria-label",
            `Add a spotted location for ${data.scientific_name || "this species"}`
        );
    }
    const addRecipeLink = document.getElementById("add-recipe-link");
    if (addRecipeLink) {
        addRecipeLink.href = `contribute.html?tab=add-recipe&species=${encodeURIComponent(data.id ?? speciesId)}`;
    }
    
    // SIGHTING COUNT
    const count = data.municipalities ? data.municipalities.length : 0;
    document.querySelector(".sighting-count-pill").textContent = `${count} sighting${count !== 1 ? 's' : ''}`;
    document.querySelector(".accent-value").textContent = `${count} location${count !== 1 ? 's' : ''}`;

    // SIGHTING LIST
    const sightingList = document.querySelector(".sightings-list");
    sightingList.innerHTML = "";

    if (data.municipalities) {
        for (const municipality of data.municipalities) {
            const provName = await getMuniProvince(municipality.municipality_id, 8);

            const li = document.createElement("li");
            li.className = "sighting-item";
            const link = document.createElement("a");
            link.className = "sighting-link";
            link.href = `/?muni=${encodeURIComponent(municipality.municipality_id)}`;
            const dot = document.createElement("div");
            dot.className = "sighting-dot";
            const info = document.createElement("div");
            info.className = "sighting-info";
            const place = document.createElement("span");
            place.className = "sighting-place";
            place.textContent = municipality.name || "Unknown municipality";
            const region = document.createElement("span");
            region.className = "sighting-region";
            region.textContent = provName || "Region VIII";
            const arrow = document.createElement("iconify-icon");
            arrow.setAttribute("icon", "mdi:chevron-right");
            arrow.className = "sighting-arrow";
            info.append(place, region);
            link.append(dot, info, arrow);
            li.append(link);
            sightingList.append(li);
        }
    } else {
        renderEmptySightings();
    }
}

// ==== LOAD HERB RECIPE LIST ==== 

function parseRecipeList(value, fallbackMode) {
    if (!value) return [];
    try {
        const parsed = JSON.parse(value);
        if (Array.isArray(parsed)) {
            return parsed.map((item) => String(item ?? "").trim()).filter(Boolean);
        }
    } catch {
        // Legacy rows stored ingredients/instructions as plain text.
    }

    const text = String(value).trim();
    if (!text) return [];
    if (fallbackMode === "ingredients") {
        return text.split(/\s*,\s*/).map((item) => item.trim()).filter(Boolean);
    }
    return text.split(/\n+|(?<=\.)\s+/).map((item) => item.trim()).filter(Boolean);
}

function formatRecipeSpecies(species = []) {
    return species
        .map((item) => `${item.scientific_name}${item.local_name ? ` (${item.local_name})` : ""}`)
        .join(", ");
}

function formatRecipeCreators(recipe) {
    const creators = parseRecipeList(recipe.creators, "creators");
    return creators.length ? creators.join(", ") : "";
}

function renderRecipeDetailList(element, items) {
    element.innerHTML = "";
    items.forEach((item) => {
        const li = document.createElement("li");
        li.textContent = item;
        element.append(li);
    });
}

function renderRecipeImage(recipe) {
    const container = document.getElementById("recipe-image-container");
    const img = document.getElementById("recipe-image");
    const credit = document.getElementById("recipe-image-credit");

    if (!recipe.image_url) {
        container.hidden = true;
        img.removeAttribute("src");
        credit.textContent = "";
        return;
    }

    container.hidden = false;
    img.alt = `${recipe.title} recipe image`;
    img.src = recipe.image_url;
    credit.textContent = recipe.image_credit || "";
}

async function loadHerbRecipeList(speciesId) {
    let data;
    try {
        data = await fetchJson(`/api/species/${speciesId}/recipes`);

        const recipeListCard = document.getElementById('display-recipe-list');
        const recipeCard = document.getElementById('display-recipe'); 

        const recipeListElement = document.getElementById('recipe-list');
        recipeListElement.innerHTML = "";
        setText("recipe-count", `${data.length} recipe${data.length === 1 ? "" : "s"}`);
        if(data.length === 0) {
            recipeListElement.innerHTML = '<p class="recipe-empty">No recipes available.</p>';
            return;
        }

        const ingredientsElement = document.getElementById('ingredients');
        const recipeInstrElement = document.getElementById('recipe-instructions');
        const recipeCreatorsElement = document.getElementById('recipe-creators');
        const recipeHerbsElement = document.getElementById('recipe-herbs');

        data.forEach(recipe => {
            const element = document.createElement('article');
            element.className = 'recipe-card';
            element.id = `recipe-${recipe.id}`;

            if (recipe.image_url) {
                const thumb = document.createElement("img");
                thumb.className = "recipe-card-thumb";
                thumb.src = recipe.image_url;
                thumb.alt = `${recipe.title} recipe image`;
                element.append(thumb);
            } else {
                const thumb = document.createElement("div");
                thumb.className = "recipe-card-thumb recipe-card-placeholder";
                thumb.innerHTML = '<iconify-icon icon="mdi:silverware-fork-knife"></iconify-icon>';
                element.append(thumb);
            }

            const body = document.createElement("div");
            body.className = "recipe-card-body";

            const title = document.createElement("h3");
            title.className = "recipe-card-title";
            title.textContent = recipe.title;

            const meta = document.createElement("p");
            meta.className = "recipe-card-meta";
            const creators = formatRecipeCreators(recipe);
            const herbs = formatRecipeSpecies(recipe.species);
            meta.textContent = [creators ? `By ${creators}` : "", herbs ? `Uses ${herbs}` : ""]
                .filter(Boolean)
                .join(" • ");

            body.append(title, meta);

            const button = document.createElement("button");
            button.type = "button";
            button.id = `recipe-btn-${recipe.id}`;
            button.className = "recipe-view-button";
            button.innerHTML = '<span>View</span><iconify-icon icon="mdi:chevron-right"></iconify-icon>';
            element.append(body, button);
            recipeListElement.append(element);

            button.addEventListener('click', event => {
                recipeCard.style.display="block";
                recipeListCard.style.display="none";

                document.getElementById('recipe-name').textContent = recipe.title;
                const creators = parseRecipeList(recipe.creators, "creators");
                recipeCreatorsElement.textContent = creators.length ? `By ${creators.join(", ")}` : "";
                const herbs = formatRecipeSpecies(recipe.species);
                recipeHerbsElement.textContent = herbs ? `Uses ${herbs}` : "";
                renderRecipeImage(recipe);
                renderRecipeDetailList(ingredientsElement, parseRecipeList(recipe.ingredients, "ingredients"));
                renderRecipeDetailList(recipeInstrElement, parseRecipeList(recipe.instructions, "steps"));
            });

        });

        document.getElementById('back-to-list').addEventListener('click', event => {
            recipeListCard.style.display="flex";
            recipeCard.style.display="none";

            ingredientsElement.innerHTML = "";
            recipeInstrElement.innerHTML = "";
            recipeCreatorsElement.textContent = "";
            recipeHerbsElement.textContent = "";
            renderRecipeImage({});
        });

    } catch (err) {
        if (err.status !== 404) {
            console.error("Error loading herb recipes:", err);
        }
        showProfileEmpty(
            err.status === 404 ? "Recipes not found" : "Could not load herb recipes",
            err.status === 404
                ? "The selected herb may have been removed or is still pending review."
                : "Please try again from the atlas or search."
        );
        return;
    }

    
}

async function getMuniProvince(muniId, regionCode) {
    if (!provinceDataPromise) {
        provinceDataPromise = fetchJson(`/api/regions/${regionCode}/provinces`);
    }
    const data = await provinceDataPromise;

    const provFromMuni = String(muniId).slice(0, 4) + "00000";
    const provFeature = data.features.find(feature => {
        return String(feature.properties.adm2_psgc) === provFromMuni;
    });

    return provFeature?.properties?.adm2_en || "";
}

function showProfileEmpty(title, message) {
    document.body.classList.add("profile-empty-state");
    setText("herb-name", title);
    document.getElementById("common-name-display").textContent = message;
    setText("common-name", "-");
    setText("family", "-");
    setText("genus", "-");
    setText("plant-description-profile", "No plant description available.");
    setText("propagation-profile", "No propagation details available.");
    setText("culinary-uses-profile", "No culinary uses available.");
    document.querySelector(".accent-value").textContent = "0 locations";
    document.querySelector(".sighting-count-pill").textContent = "0 sightings";
    document.getElementById("add-location-link").style.display = "none";
    const imgContainer = document.getElementById("herb-image-container");
    imgContainer.classList.remove("is-loading");
    imgContainer.classList.add("no-image");
    renderEmptySightings("No sightings to show.");
}

function renderEmptySightings(message = "No documented sightings yet.") {
    const sightingList = document.querySelector(".sightings-list");
    sightingList.innerHTML = "";
    const li = document.createElement("li");
    li.className = "sighting-empty";
    li.textContent = message;
    sightingList.append(li);
}
