import { addNav } from "./nav.js";
import { currentRelativeUrl, fetchJson, getAuthState, setStatus } from "./utils.js";

const REGION_CODE = 8;
let searchAbortController = null;
let municipalitiesCache = null;
const selectedRecipeHerbs = new Map();

async function init() {
    const auth = await getAuthState();
    addNav(auth.user?.username, auth.role, "contribute");
    if (auth.role === "not-auth") {
        renderLoginRequired();
        return;
    }

    await loadFilterOptions(REGION_CODE);
    setupDynamicList("local-names-list", "Local name");
    setupDynamicList("recipe-ingredients-list", "Ingredient");
    setupDynamicList("recipe-steps-list", "Step");
    setupDynamicList("recipe-creators-list", "Creator");
    renderSelectedRecipeHerbs();

    // Tab switching
    document.querySelectorAll('.tab-button').forEach(button => {
        button.addEventListener('click', (e) => {
            e.preventDefault();
            switchTab(button.getAttribute('data-tab'));
        });
    });

    // Tab 1: Add New Herb - province/municipality filtering
    document.querySelector('#js-prov-filter').addEventListener('change', event => {
        if(event.target.value === "") document.querySelector('#js-muni-filter').disabled = true;
        else changeMunicipality(REGION_CODE, 'js-muni-filter');
    });

    // Tab 2: Add Location - province/municipality filtering
    document.querySelector('#js-prov-filter-location').addEventListener('change', event => {
        if(event.target.value === "") document.querySelector('#js-muni-filter-location').disabled = true;
        else changeMunicipality(REGION_CODE, 'js-muni-filter-location');
    });

    // Tab 2: Herb search with debouncing
    const herbSearchInput = document.getElementById('herb-search');
    let searchTimeout;
    herbSearchInput.addEventListener('input', (e) => {
        clearTimeout(searchTimeout);
        const query = e.target.value.trim();
        
        if (query.length < 2) {
            document.getElementById('search-results').style.display = 'none';
            const hint = document.getElementById('search-hint');
            hint.textContent = 'Type at least 2 letters to search herbs.';
            hint.style.display = query.length === 0 ? 'none' : 'block';
            return;
        }
        
        searchTimeout = setTimeout(() => {
            searchHerbs(query);
        }, 300);
    });

    // Tab 3: Herb search (Add Recipe)
    const recipeSearchInput = document.getElementById("recipe-herb-search");
    const recipeResults = document.getElementById("recipe-search-results");
    const recipeHint = document.getElementById("recipe-search-hint");

    let recipeTimeout;

    recipeSearchInput.addEventListener("input", (e) => {
        clearTimeout(recipeTimeout);
        const query = e.target.value.trim();

        if (query.length < 2) {
            recipeResults.style.display = "none";
            recipeHint.style.display = "block";
            recipeHint.textContent = "Type at least 2 letters to search herbs.";
            return;
        }

        recipeTimeout = setTimeout(() => {
            searchHerbsForRecipe(query);
        }, 300);
    });

    // Close search results when clicking elsewhere
    document.addEventListener('click', (e) => {
        if (!(e.target instanceof Element)) return;
        if (!e.target.closest('#herb-search') && !e.target.closest('#search-results')) {
            document.getElementById('search-results').style.display = 'none';
        }
        if (!e.target.closest('#recipe-herb-search') && !e.target.closest('#recipe-search-results')) {
            recipeResults.style.display = 'none';
        }
    });

    await applyInitialUrlState();
}

init();

function renderLoginRequired() {
    const container = document.querySelector(".contribute-container .container");
    const loginHref = `auth.html?next=${encodeURIComponent(currentRelativeUrl())}`;
    container.innerHTML = "";
    const card = document.createElement("div");
    card.className = "content auth-required";
    const title = document.createElement("h1");
    title.textContent = "Log in to contribute";
    const copy = document.createElement("p");
    copy.textContent = "HERB8 contributions are reviewed by admins, so submissions need to be tied to an account.";
    const link = document.createElement("a");
    link.className = "primary-link-button";
    link.href = loginHref;
    link.textContent = "Log In or Register";
    card.append(title, copy, link);
    container.append(card);
}

// Tab switching logic
function switchTab(tabName) {
    if (!document.getElementById(tabName)) return;

    // Hide all tabs
    document.querySelectorAll('.tab-content').forEach(tab => {
        tab.classList.remove('active');
    });
    
    // Deactivate all buttons
    document.querySelectorAll('.tab-button').forEach(btn => {
        btn.classList.remove('active');
    });
    
    // Show selected tab
    document.getElementById(tabName).classList.add('active');
    document.querySelector(`[data-tab="${tabName}"]`).classList.add('active');
    
    // Clear form state when switching tabs
    clearAllMessages();
    if (tabName === 'add-location') {
        resetAddLocationForm();
    }
}

async function applyInitialUrlState() {
    const params = new URLSearchParams(window.location.search);
    const requestedTab = params.get('tab');
    const speciesId = params.get('species') || params.get('species_id');
    let selectedTab = 'add-recipe';

    if (requestedTab === 'add-herb' || requestedTab === 'add-location' || requestedTab === 'add-recipe') {
        selectedTab = requestedTab;
    } else if (speciesId) {
        selectedTab = 'add-location';
    }

    switchTab(selectedTab);

    if (speciesId) {
        if (selectedTab === 'add-recipe') {
            await preselectRecipeSpecies(speciesId);
        } else {
            await preselectSpecies(speciesId);
        }
    }
}

async function preselectSpecies(speciesId) {
    const id = parseInt(speciesId, 10);
    if (isNaN(id)) {
        printStatus("location-error", "The selected herb link is invalid.");
        return;
    }

    try {
        const herb = await fetchJson(`/api/species/${id}`);
        applySelectedHerb(herb);
    } catch (err) {
        console.error(err);
        printStatus("location-error", err.message || "Could not load the selected herb.", true);
    }
}

async function preselectRecipeSpecies(speciesId) {
    const id = parseInt(speciesId, 10);
    if (isNaN(id)) {
        printStatus("recipe-error", "The selected herb link is invalid.", true);
        return;
    }

    try {
        const herb = await fetchJson(`/api/species/${id}`);
        addRecipeHerb(herb);
    } catch (err) {
        console.error(err);
        printStatus("recipe-error", err.message || "Could not load the selected herb.", true);
    }
}

// Add New Herb form submission (existing logic)
document.getElementById("contribute-form").addEventListener("submit", async (e) => {
    e.preventDefault();
    clearAllMessages();

    let data = null;
    let id = null;
    try {
        const local_names = getLocalNameEntries();
        if (local_names.length === 0) {
            printStatus("contri-error", "Please add at least one local name.", true);
            return;
        }

        const data = await fetchJson("/api/species", {
            method: "POST",
            headers: {
                "Content-Type": "application/json"
            },
            body: JSON.stringify({
                scientific_name: document.getElementById("sci-name").value,
                local_name: local_names[0]?.name ?? "",
                local_names,
                genus: document.getElementById("genus").value,
                family: document.getElementById("family").value,
                plant_description: document.getElementById("plant-description").value,
                propagation: document.getElementById("propagation").value,
                culinary_uses: document.getElementById("culinary-uses").value,
                image_url: document.getElementById("image-url").value,
                image_attribution: document.getElementById("image-attribution").value,
            }),
            credentials: "include"
        });

        id = data.id;

        await fetchJson("/api/occurrences", {
            method: "POST",
            headers: {
                "Content-Type": "application/json"
            },
            body: JSON.stringify({
                species_id: id,
                municipality_id: document.getElementById("js-muni-filter").value,
            }),
            credentials: "include"
        });

        printStatus("contri-success", "Successfully submitted new herb. Please wait 2-3 days for admin review.");
        clearAddHerbForm();
    } catch(err) {
        console.error(err);
        printStatus("contri-error", err.message || "An error occurred. Please try again.", true);
    }
});

// Add Location form submission (new logic)
document.getElementById("add-location-form").addEventListener("submit", async (e) => {
    e.preventDefault();
    clearAllMessages();

    const speciesId = document.getElementById('selected-species-id').value;
    const municipalityId = document.getElementById('js-muni-filter-location').value;

    if (!speciesId || !municipalityId) {
        printStatus("location-error", "Please select both herb and municipality.");
        return;
    }

    try {
        await fetchJson("/api/occurrences", {
            method: "POST",
            headers: {
                "Content-Type": "application/json"
            },
            body: JSON.stringify({
                species_id: parseInt(speciesId),
                municipality_id: municipalityId,
            }),
            credentials: "include"
        });

        printStatus("location-success", "Successfully added location. Please wait 2-3 days for admin review.");
        resetAddLocationForm();
    } catch(err) {
        console.error(err);
        const message = err.status === 409
            ? "This herb location has already been recorded for this municipality."
            : err.message || "An error occurred. Please try again.";
        printStatus("location-error", message, true);
    }
});


document.getElementById("recipe-form").addEventListener("submit", async (e) => {
    e.preventDefault();

    const errorEl = document.getElementById("recipe-error");
    const successEl = document.getElementById("recipe-success");

    errorEl.textContent = "";
    successEl.textContent = "";

    const title = document.getElementById("recipe-title").value.trim();
    const ingredients = getDynamicListValues("recipe-ingredients-list");
    const steps = getDynamicListValues("recipe-steps-list");
    const creators = getDynamicListValues("recipe-creators-list");
    const image_url = document.getElementById("recipe-image-url").value.trim();
    const image_credit = document.getElementById("recipe-image-credit").value.trim();
    const species_ids = Array.from(selectedRecipeHerbs.keys());

    if (!title || species_ids.length === 0 || ingredients.length === 0 || steps.length === 0) {
        printStatus("recipe-error", "Please add a title, at least one herb, one ingredient, and one step.", true);
        return;
    }

    try {
        await fetchJson("/api/recipes", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({
                title,
                ingredients,
                steps,
                species_ids,
                creators,
                image_url,
                image_credit,
            }),
            credentials: "include",
        });
        
        printStatus('recipe-success', 'Successfully added recipe. Please wait 2-3 days for admin review.');
        e.target.reset();
        selectedRecipeHerbs.clear();
        renderSelectedRecipeHerbs();
        resetDynamicList("recipe-ingredients-list");
        resetDynamicList("recipe-steps-list");
        resetDynamicList("recipe-creators-list");
    } catch (err) {
        printStatus("recipe-error", err.message || "An error occurred. Please try again.", true);
    }
});

function setupDynamicList(listId, placeholder) {
    const list = document.getElementById(listId);
    list.dataset.placeholder = placeholder;
    list.dataset.dragIndex = "";
    list.innerHTML = "";
    appendDynamicRow(list, "");

    list.addEventListener("input", () => ensureTrailingDynamicRow(list));
    list.addEventListener("click", (event) => handleDynamicListClick(event, list));
    list.addEventListener("dragstart", (event) => {
        const row = event.target.closest(".list-row");
        if (!row) return;
        list.dataset.dragIndex = String(Array.from(list.children).indexOf(row));
    });
    list.addEventListener("dragover", (event) => event.preventDefault());
    list.addEventListener("drop", (event) => {
        event.preventDefault();
        const row = event.target.closest(".list-row");
        if (!row) return;
        const from = parseInt(list.dataset.dragIndex, 10);
        const to = Array.from(list.children).indexOf(row);
        if (!isNaN(from) && from !== to) moveDynamicRow(list, from, to);
        list.dataset.dragIndex = "";
    });
}

function resetDynamicList(listId) {
    const list = document.getElementById(listId);
    list.innerHTML = "";
    appendDynamicRow(list, "");
}

function appendDynamicRow(list, value) {
    const row = document.createElement("div");
    row.className = "list-row";
    row.draggable = true;

    const input = document.createElement("input");
    input.type = "text";
    input.value = typeof value === "object" && value !== null ? value.name || "" : value;
    input.placeholder = list.dataset.placeholder;

    if (list.dataset.listType === "local-names") {
        row.classList.add("has-language");
        const language = document.createElement("select");
        language.className = "local-name-language";
        language.setAttribute("aria-label", "Local name language");
        language.innerHTML = `
            <option value="war">Waray</option>
            <option value="ceb">Cebuano</option>
            <option value="tgl">Tagalog</option>
            <option value="eng">English</option>
            <option value="other">Other</option>
        `;
        language.value = typeof value === "object" && value !== null && value.language
            ? value.language
            : "war";
        row.append(input, language);
    } else {
        row.append(input);
    }

    const controls = document.createElement("div");
    controls.className = "row-controls";
    controls.innerHTML = `
        <button type="button" data-action="up" title="Move up" aria-label="Move up"><iconify-icon icon="mdi:chevron-up"></iconify-icon></button>
        <button type="button" data-action="down" title="Move down" aria-label="Move down"><iconify-icon icon="mdi:chevron-down"></iconify-icon></button>
        <button type="button" data-action="remove" title="Remove" aria-label="Remove"><iconify-icon icon="mdi:close"></iconify-icon></button>
    `;

    row.append(controls);
    list.append(row);
    updateDynamicControls(list);
}

function ensureTrailingDynamicRow(list) {
    const rows = Array.from(list.querySelectorAll(".list-row"));
    const lastInput = rows.at(-1)?.querySelector("input");
    if (!lastInput || lastInput.value.trim()) {
        appendDynamicRow(list, "");
    }
    updateDynamicControls(list);
}

function handleDynamicListClick(event, list) {
    const button = event.target.closest("button[data-action]");
    if (!button) return;

    const row = button.closest(".list-row");
    const rows = Array.from(list.children);
    const index = rows.indexOf(row);

    if (button.dataset.action === "remove") {
        row.remove();
        if (list.children.length === 0) appendDynamicRow(list, "");
        ensureTrailingDynamicRow(list);
        return;
    }
    if (button.dataset.action === "up") moveDynamicRow(list, index, index - 1);
    if (button.dataset.action === "down") moveDynamicRow(list, index, index + 1);
}

function moveDynamicRow(list, from, to) {
    const values = list.dataset.listType === "local-names"
        ? getLocalNameRows(list, { includeEmpty: true })
        : Array.from(list.querySelectorAll("input")).map((input) => input.value);
    if (from < 0 || to < 0 || from >= values.length || to >= values.length) return;
    const [value] = values.splice(from, 1);
    values.splice(to, 0, value);
    list.innerHTML = "";
    values.forEach((item) => appendDynamicRow(list, item));
    ensureTrailingDynamicRow(list);
}

function updateDynamicControls(list) {
    const rows = Array.from(list.querySelectorAll(".list-row"));
    rows.forEach((row, index) => {
        const input = row.querySelector("input");
        const isTrailingEmpty = index === rows.length - 1 && !input.value.trim();
        row.querySelector('[data-action="up"]').disabled = index === 0 || isTrailingEmpty;
        row.querySelector('[data-action="down"]').disabled = index >= rows.length - 2 || isTrailingEmpty;
        row.querySelector('[data-action="remove"]').disabled = rows.length === 1 || isTrailingEmpty;
    });
}

function getDynamicListValues(listId) {
    return Array.from(document.querySelectorAll(`#${listId} input`))
        .map((input) => input.value.trim())
        .filter(Boolean);
}

function getLocalNameRows(list, opts = {}) {
    return Array.from(list.querySelectorAll(".list-row"))
        .map((row) => ({
            name: row.querySelector("input")?.value.trim() ?? "",
            language: row.querySelector("select")?.value || "other",
        }))
        .filter((entry) => opts.includeEmpty || entry.name);
}

function getLocalNameEntries() {
    return getLocalNameRows(document.getElementById("local-names-list"));
}

function localNamesFor(herb) {
    if (Array.isArray(herb?.local_names)) {
        return herb.local_names.map((name) => String(name).trim()).filter(Boolean);
    }
    return String(herb?.local_name ?? "")
        .split(",")
        .map((name) => name.trim())
        .filter(Boolean);
}

function primaryLocalName(herb) {
    return localNamesFor(herb)[0] || "";
}

function formatLocalNames(herb) {
    return localNamesFor(herb).join(", ");
}

// Search for herbs by scientific or local name
async function searchHerbs(query) {
    if (searchAbortController) {
        searchAbortController.abort();
    }
    searchAbortController = new AbortController();

    try {
        const res = await fetch(`/api/species/search/approved?q=${encodeURIComponent(query)}&limit=10`, {
            signal: searchAbortController.signal
        });
        const results = await res.json();

        if (!Array.isArray(results)) {
            throw new Error('Unexpected search response');
        }

        if (results.length > 0) {
            renderSearchResults(results);
            document.getElementById('search-hint').style.display = 'none';
            return;
        }

        // Fallback: show some approved herbs so users can still proceed.
        const fallbackRes = await fetch('/api/species/search/approved?limit=10', {
            signal: searchAbortController.signal
        });
        const fallbackResults = await fallbackRes.json();

        if (!Array.isArray(fallbackResults) || fallbackResults.length === 0) {
            document.getElementById('search-hint').textContent = 'No herbs found';
            document.getElementById('search-hint').style.display = 'block';
            document.getElementById('search-results').style.display = 'none';
            return;
        }

        renderSearchResults(fallbackResults);
        document.getElementById('search-hint').textContent = 'No exact matches. Showing available herbs.';
        document.getElementById('search-hint').style.display = 'block';
    } catch(err) {
        if (err.name !== 'AbortError') {
            console.error('Search error:', err);
            document.getElementById('search-hint').textContent = 'Search failed. Please try again.';
            document.getElementById('search-hint').style.display = 'block';
        }
    }
}

function renderSearchResults(results) {
    const resultsList = document.getElementById('search-results');
    const hint = document.getElementById('search-hint');
    resultsList.innerHTML = '';

    results.forEach(herb => {
        const li = document.createElement('li');
        li.className = 'search-result-item';
        const primary = primaryLocalName(herb);
        const displayName = `${herb.scientific_name}${primary ? ` (${primary})` : ''}`;
        li.textContent = displayName;
        li.dataset.speciesId = herb.id;
        li.dataset.scientificName = herb.scientific_name;
        li.dataset.localName = formatLocalNames(herb);
        li.dataset.localNames = JSON.stringify(localNamesFor(herb));
        li.dataset.genus = herb.genus;
        li.dataset.family = herb.family;
        li.dataset.documentedUse = herb.documented_use || '';
        li.dataset.plantDescription = herb.plant_description || '';
        li.dataset.propagation = herb.propagation || '';
        li.dataset.culinaryUses = herb.culinary_uses || herb.documented_use || '';

        li.addEventListener('click', () => selectHerb(li));
        resultsList.appendChild(li);
    });

    resultsList.style.display = 'block';
    hint.textContent = 'Select one herb from the list below.';
    hint.style.display = 'block';
}

// Select a herb from search results
function selectHerb(element) {
    applySelectedHerb({
        id: element.dataset.speciesId,
        scientific_name: element.dataset.scientificName,
        local_name: element.dataset.localName,
        local_names: JSON.parse(element.dataset.localNames || '[]'),
        genus: element.dataset.genus,
        family: element.dataset.family,
        documented_use: element.dataset.documentedUse,
        plant_description: element.dataset.plantDescription,
        propagation: element.dataset.propagation,
        culinary_uses: element.dataset.culinaryUses,
    }, element.textContent);
}

function applySelectedHerb(herb, displayText) {
    document.getElementById('selected-species-id').value = herb.id;

    document.getElementById('selected-sci-name').value = herb.scientific_name || '';
    document.getElementById('selected-local-name').value = formatLocalNames(herb);
    document.getElementById('selected-genus').value = herb.genus || '';
    document.getElementById('selected-family').value = herb.family || '';
    document.getElementById('selected-plant-description').value = herb.plant_description || '';
    document.getElementById('selected-propagation').value = herb.propagation || '';
    document.getElementById('selected-culinary-uses').value = herb.culinary_uses || herb.documented_use || '';

    // Show herb details
    document.getElementById('herb-details').style.display = 'block';

    // Update search input and hide dropdown
    document.getElementById('herb-search').value = displayText || formatHerbDisplayName(herb);
    document.getElementById('search-results').style.display = 'none';

    // Enable municipality selector
    document.getElementById('js-muni-filter-location');//.disabled = false;
    document.getElementById('add-location-submit').disabled = false;
}

function formatHerbDisplayName(herb) {
    const primary = primaryLocalName(herb);
    return `${herb.scientific_name || 'Selected herb'}${primary ? ` (${primary})` : ''}`;
}

function renderSelectedRecipeHerbs() {
    const container = document.getElementById("selected-recipe-herbs");
    container.innerHTML = "";

    for (const herb of selectedRecipeHerbs.values()) {
        const chip = document.createElement("div");
        chip.className = "selected-herb-chip";
        chip.dataset.speciesId = String(herb.id);

        const label = document.createElement("span");
        label.textContent = herb.label;

        const remove = document.createElement("button");
        remove.type = "button";
        remove.title = "Remove herb";
        remove.setAttribute("aria-label", `Remove ${herb.label}`);
        remove.innerHTML = `<iconify-icon icon="mdi:close"></iconify-icon>`;
        remove.addEventListener("click", () => {
            selectedRecipeHerbs.delete(herb.id);
            renderSelectedRecipeHerbs();
        });

        chip.append(label, remove);
        container.append(chip);
    }
}

function addRecipeHerb(herb, displayText) {
    const id = parseInt(String(herb.id), 10);
    if (isNaN(id)) return;

    selectedRecipeHerbs.set(id, {
        id,
        label: displayText || formatHerbDisplayName(herb),
    });
    renderSelectedRecipeHerbs();

    if (searchAbortController) {
        searchAbortController.abort();
        searchAbortController = null;
    }

    const searchInput = document.getElementById("recipe-herb-search");
    const recipeResults = document.getElementById("recipe-search-results");
    const recipeHint = document.getElementById("recipe-search-hint");
    searchInput.value = "";
    recipeResults.innerHTML = "";
    recipeResults.style.display = "none";
    recipeHint.style.display = "none";
}

// Reset Add Location form
function resetAddLocationForm() {
    document.getElementById('add-location-form').reset();
    document.getElementById('selected-species-id').value = '';
    document.getElementById('herb-details').style.display = 'none';
    document.getElementById('herb-search').value = '';
    document.getElementById('search-results').style.display = 'none';
    document.getElementById('search-results').innerHTML = '';
    document.getElementById('search-hint').style.display = 'none';
    document.getElementById('js-muni-filter-location').disabled = true;
    document.getElementById('add-location-submit').disabled = true;
}

// Clear Add Herb form (existing logic, renamed)
function clearAddHerbForm() {  
    const ids = [
        'sci-name',
        'genus',
        'family',
        'plant-description',
        'propagation',
        'culinary-uses',
        'image-url',
        'image-attribution',
        'js-prov-filter',
        'js-muni-filter'
    ];
    for(const id of ids) {
        document.getElementById(id).value = "";
    }
    resetDynamicList("local-names-list");
    document.querySelector('#js-muni-filter').disabled = true;
}

// Clear all status messages
function clearAllMessages() {
    document.getElementById('contri-error').innerHTML = '';
    document.getElementById('contri-error').style.display = 'none';
    document.getElementById('contri-success').innerHTML = '';
    document.getElementById('contri-success').style.display = 'none';
    document.getElementById('location-error').innerHTML = '';
    document.getElementById('location-error').style.display = 'none';
    document.getElementById('location-success').innerHTML = '';
    document.getElementById('location-success').style.display = 'none';
    document.getElementById('recipe-error').innerHTML = '';
    document.getElementById('recipe-error').style.display = 'none';
    document.getElementById('recipe-success').innerHTML = '';
    document.getElementById('recipe-success').style.display = 'none';
}

// Print status message with auto-hide
function printStatus(id, content, isError = false) {
    setStatus(id, content, { isError });
}

// Load filter options for both tabs
export async function loadFilterOptions(regionCode) {
    const [provinceData, municipalityData] = await Promise.all([
        fetchJson("/api/regions/" + regionCode + "/provinces"),
        loadMunicipalities(regionCode),
    ]);

    // LOADING PROVINCES INTO FILTER OPTIONS FOR TAB 1
    try {
        const provincesElement = document.querySelector("#js-prov-filter");
        insertChild(provincesElement, "Select a Province in Region 8", "", true);
        provinceData.features.forEach((feature) => {
            const provinceName = feature.properties.adm2_en;
            const provinceValue = feature.properties.adm2_psgc;
            insertChild(provincesElement, provinceName, provinceValue, false);
        });
    } catch (err) {
        console.error("Error loading provinces:", err);
    }

    // LOAD MUNICIPALITY FILTER OPTIONS FOR TAB 1
    try {
        const munisElement = document.querySelector("#js-muni-filter");
        //console.log(munisElement);
        insertChild(munisElement, "Select a Municipality in Region 8", "", true)
        municipalityData.features.forEach((feature) => {
            const muniName = feature.properties.adm3_en;
            const muniValue = feature.properties.adm3_psgc;
            insertChild(munisElement, muniName, muniValue, false);
        });
    } catch (err) {
        console.error("Error loading municipalities:", err);
    }

    // LOADING PROVINCES INTO FILTER OPTIONS FOR TAB 2
    try {
        const provincesElement = document.querySelector("#js-prov-filter-location");
        insertChild(provincesElement, "Select a Province in Region 8", "", true);
        provinceData.features.forEach((feature) => {
            const provinceName = feature.properties.adm2_en;
            const provinceValue = feature.properties.adm2_psgc;
            insertChild(provincesElement, provinceName, provinceValue, false);
        });
    } catch (err) {
        console.error("Error loading provinces:", err);
    }

    // LOAD MUNICIPALITY FILTER OPTIONS FOR TAB 2
    try {
        const munisElement = document.querySelector("#js-muni-filter-location");
        insertChild(munisElement, "Select a Municipality in Region 8", "", true)
        municipalityData.features.forEach((feature) => {
            const muniName = feature.properties.adm3_en;
            const muniValue = feature.properties.adm3_psgc;
            insertChild(munisElement, muniName, muniValue, false);
        });
    } catch (err) {
        console.error("Error loading municipalities:", err);
    }
}

// ONCHANGE PROVINCE FILTER
export async function changeMunicipality(regionCode, municipalitySelectId) {
    try {
        const data = await loadMunicipalities(regionCode);
        
        const provinceSelectId = municipalitySelectId === 'js-muni-filter' ? 'js-prov-filter' : 'js-prov-filter-location';
        const provinceElement = document.querySelector("#" + provinceSelectId);
        const provinceValue = provinceElement.value;

        const munisElement = document.querySelector("#" + municipalitySelectId);
        munisElement.innerHTML = "";
        insertChild(munisElement, "Select a Municipality in Region 8", "", true)
        data.features.forEach((feature) => {
            const muniProvince = String(feature.properties.adm2_psgc).slice(0, 4) + "00000";

            if(provinceValue != "" && muniProvince != provinceValue)    
                return;

            const muniName = feature.properties.adm3_en;
            const muniValue = feature.properties.adm3_psgc;
            insertChild(munisElement, muniName, muniValue, false);
        });

        munisElement.disabled=false;
    } catch (err) {
        console.error("Error loading municipalities:", err);
    }
}

// REUSABLE INSERTCHILD FUNCTION
function insertChild(parentElement, childName, childValue, isSelected) {
    const newOption = document.createElement("option");
    newOption.textContent = childName;
    newOption.value = childValue;
    newOption.selected = isSelected;
    
    parentElement.appendChild(newOption);
}

async function loadMunicipalities(regionCode) {
    if (!municipalitiesCache) {
        municipalitiesCache = await fetchJson("/api/regions/" + regionCode + "/municipalities");
    }
    return municipalitiesCache;
}

async function searchHerbsForRecipe(query) {
    if (searchAbortController) {
        searchAbortController.abort();
    }
    searchAbortController = new AbortController();

    try {
        const res = await fetch(
            `/api/species/search/approved?q=${encodeURIComponent(query)}&limit=10`,
            { signal: searchAbortController.signal }
        );

        const results = await res.json();

        if (!Array.isArray(results)) {
            throw new Error("Unexpected search response");
        }

        const recipeResults = document.getElementById("recipe-search-results");
        const recipeHint = document.getElementById("recipe-search-hint");

        recipeResults.innerHTML = "";

        if (results.length === 0) {
            recipeResults.style.display = "none";
            recipeHint.style.display = "block";
            recipeHint.textContent = "No herbs found";
            return;
        }

        results.forEach(herb => {
            const li = document.createElement("li");
            li.className = "search-result-item";
            li.textContent = formatHerbDisplayName(herb);

            const selectRecipeHerb = (event) => {
                event.preventDefault();
                event.stopPropagation();
                addRecipeHerb(herb, li.textContent);
            };
            li.addEventListener("mousedown", selectRecipeHerb);
            li.addEventListener("click", selectRecipeHerb);

            recipeResults.appendChild(li);
        });

        recipeResults.style.display = "block";
        recipeHint.style.display = "block";
        recipeHint.textContent = "Select a herb to add it to this recipe.";

    } catch (err) {
        if (err.name !== "AbortError") {
            console.error(err);
        }
    }
}
