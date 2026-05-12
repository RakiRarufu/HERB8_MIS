import { addNav } from "./nav.js";

let approvedSpeciesData = [];
let approvedOccurrencesData = [];
const APPROVED_PAGE_SIZE = 30;
let approvedVisibleCount = APPROVED_PAGE_SIZE;

function escapeHtml(str) {
    if (str == null) return '';
    const div = document.createElement('div');
    div.appendChild(document.createTextNode(String(str)));
    return div.innerHTML;
}

function speciesField(value, fallback = '-') {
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

function primaryLocalName(species) {
    return localNamesFor(species)[0] || "";
}

function formatLocalNames(species) {
    return localNamesFor(species).join(", ");
}

// ─── Init ───────────────────────────────────────────────────────────

async function init() {
    try {
        const authRes = await fetch("/api/auth/me");
        const authData = authRes.ok ? await authRes.json() : null;
        const role = authRes.ok ? (authData?.role || "contributor") : "not-auth";

        console.log(authData);
        if (role !== "admin") {
            await addNav(authData?.username, role, "admin");
            window.location.href = "/";
            return;
        }

        await addNav(authData?.username, role, "admin");
        await loadAllQueues();
    } catch (error) {
        console.error("Initialization failed:", error);
        await addNav(null, "not-auth", "admin");
        window.location.href = "/";
    }
}

// ─── Data Loading ───────────────────────────────────────────────────

async function loadAllQueues() {
    const [speciesRes, occRes, recipeRes, approvedSpeciesRes, approvedOccRes] = await Promise.all([
        fetch('/api/submissions?type=species&status=pending'),
        fetch('/api/submissions?type=occurrence&status=pending'),
        fetch('/api/submissions?type=recipe&status=pending'),
        fetch('/api/submissions?type=species&status=approved&limit=500'),
        fetch('/api/submissions?type=occurrence&status=approved&limit=500')
    ]);

    const species = speciesRes.ok ? await speciesRes.json() : [];
    const occurrences = occRes.ok ? await occRes.json() : [];
    const recipes = recipeRes.ok ? await recipeRes.json() : [];
    approvedSpeciesData = approvedSpeciesRes.ok ? await approvedSpeciesRes.json() : [];
    approvedOccurrencesData = approvedOccRes.ok ? await approvedOccRes.json() : [];

    renderAll(species, occurrences, recipes);
}

// ─── Render ─────────────────────────────────────────────────────────

function renderAll(species, occurrences, recipes) {
    renderPendingQueues(species, occurrences, recipes);
    renderApprovedQueues();
}

function renderPendingQueues(species, occurrences, recipes) {
    const container = document.getElementById('pending-queues');
    container.innerHTML = `
        <div class="queue-grid">
            <section class="queue-panel">
                <h3>Pending Species</h3>
                <div id="pending-species-list"></div>
            </section>
            <section class="queue-panel">
                <h3>Pending Occurrences</h3>
                <div id="pending-occurrences-list"></div>
            </section>
            <section class="queue-panel">
                <h3>Pending Recipes</h3>
                <div id="pending-recipes-list"></div>
            </section>
        </div>
    `;

    const speciesBox = document.getElementById('pending-species-list');
    const occBox = document.getElementById('pending-occurrences-list');
    const recipeBox = document.getElementById('pending-recipes-list');

    if (!species.length) {
        speciesBox.innerHTML = '<p class="queue-empty">No pending species submissions.</p>';
    } else {
        species.forEach((s) => speciesBox.appendChild(createSpeciesCard(s)));
    }

    if (!occurrences.length) {
        occBox.innerHTML = '<p class="queue-empty">No pending occurrence submissions.</p>';
    } else {
        occurrences.forEach((o) => occBox.appendChild(createOccurrenceCard(o)));
    }

    if (!recipes.length) {
        recipeBox.innerHTML = '<p class="queue-empty">No pending recipe submissions.</p>';
    } else {
        recipes.forEach((recipe) => recipeBox.appendChild(createRecipeCard(recipe)));
    }
}

function getApprovedFilters() {
    return {
        species: document.getElementById('approved-species-filter')?.value.trim().toLowerCase() ?? '',
        occurrence: document.getElementById('approved-occurrence-filter')?.value.trim().toLowerCase() ?? '',
    };
}

function renderApprovedQueues() {
    const container = document.getElementById('approved-queue');
    if (!container) return;

    const filters = getApprovedFilters();

    const occurrenceMatchHaystack = (o) => {
        const occSpecies = o.species ?? {};
        return [
            occSpecies.scientific_name,
            formatLocalNames(occSpecies),
            o.municipality,
        ]
            .filter(Boolean)
            .join(' ')
            .toLowerCase();
    };

    let filteredSpecies = approvedSpeciesData.filter((s) => {
        const haystack = [s.scientific_name, formatLocalNames(s), s.genus, s.family]
            .filter(Boolean)
            .join(' ')
            .toLowerCase();
        return !filters.species || haystack.includes(filters.species);
    });

    if (filters.occurrence) {
        filteredSpecies = filteredSpecies.filter((s) =>
            approvedOccurrencesData.some((o) =>
                o.species_id === s.id && occurrenceMatchHaystack(o).includes(filters.occurrence)
            )
        );
    }

    if (!filteredSpecies.length) {
        container.innerHTML = '<p class="queue-empty">No approved species match your filters.</p>';
        return;
    }

    container.innerHTML = '';
    const visibleSpecies = filteredSpecies.slice(0, approvedVisibleCount);
    for (const species of visibleSpecies) {
        const groupedOccurrences = approvedOccurrencesData.filter((o) => {
            const haystack = occurrenceMatchHaystack(o);
            return o.species_id === species.id && (!filters.occurrence || haystack.includes(filters.occurrence));
        });
        container.appendChild(createSpeciesCard(species, groupedOccurrences));
    }

    if (filteredSpecies.length > visibleSpecies.length) {
        const button = document.createElement('button');
        button.type = 'button';
        button.className = 'btn-admin btn-load-more';
        button.textContent = `Load more (${filteredSpecies.length - visibleSpecies.length} remaining)`;
        button.addEventListener('click', () => {
            approvedVisibleCount += APPROVED_PAGE_SIZE;
            renderApprovedQueues();
        });
        container.appendChild(button);
    }
}

// ─── Status ─────────────────────────────────────────────────────────

function showStatus(message, isError = false) {
    const status = document.getElementById('admin-status');
    status.textContent = message;
    status.className = `admin-status ${isError ? 'error' : 'success'}`;
    clearTimeout(status._timeout);
    status._timeout = setTimeout(() => {
        status.className = 'admin-status';
    }, 5000);
}

// ─── API Actions ────────────────────────────────────────────────────

async function moderateAction(url, okMessage) {
    try {
        const res = await fetch(url, { method: 'POST' });
        const data = await res.json().catch(() => ({}));
        if (!res.ok) {
            showStatus(data.error || 'Action failed.', true);
            return false;
        }
        showStatus(okMessage, false);
        return true;
    } catch (err) {
        console.error(err);
        showStatus('Action failed due to a network error.', true);
        return false;
    }
}

// ─── Pending Actions (approve / reject only) ────────────────────────

async function approveSpecies(btn, id) {
    btn.disabled = true;
    const ok = await moderateAction(
        `/api/submissions/species/${id}/approve`,
        `Species #${id} approved.`
    );
    if (ok) removeCard(`species-${id}`);
    else btn.disabled = false;
}

async function rejectSpecies(btn, id) {
    btn.disabled = true;
    const ok = await moderateAction(
        `/api/submissions/species/${id}/reject`,
        `Species #${id} rejected.`
    );
    if (ok) removeCard(`species-${id}`);
    else btn.disabled = false;
}

async function approveOccurrence(btn, id) {
    btn.disabled = true;
    const ok = await moderateAction(
        `/api/submissions/occurrences/${id}/approve`,
        `Occurrence #${id} approved.`
    );
    if (ok) removeCard(`occurrence-${id}`);
    else btn.disabled = false;
}

async function rejectOccurrence(btn, id) {
    btn.disabled = true;
    const ok = await moderateAction(
        `/api/submissions/occurrences/${id}/reject`,
        `Occurrence #${id} rejected.`
    );
    if (ok) removeCard(`occurrence-${id}`);
    else btn.disabled = false;
}

async function approveRecipe(btn, id) {
    btn.disabled = true;
    const ok = await moderateAction(
        `/api/submissions/recipes/${id}/approve`,
        `Recipe #${id} approved.`
    );
    if (ok) removeCard(`recipe-${id}`);
    else btn.disabled = false;
    return ok;
}

async function rejectRecipe(btn, id) {
    btn.disabled = true;
    const ok = await moderateAction(
        `/api/submissions/recipes/${id}/reject`,
        `Recipe #${id} rejected.`
    );
    if (ok) removeCard(`recipe-${id}`);
    else btn.disabled = false;
    return ok;
}

// ─── Approved Actions (edit inline, delete) ─────────────────────────

async function deleteSpecies(btn, id) {
    if (!confirm('Delete this species and its occurrences? This cannot be undone.')) return;
    btn.disabled = true;
    try {
        const res = await fetch(`/api/submissions/species/${id}`, { method: 'DELETE' });
        if (res.ok) {
            removeCard(`species-${id}`);
            approvedSpeciesData = approvedSpeciesData.filter((s) => s.id !== id);
            approvedOccurrencesData = approvedOccurrencesData.filter((o) => o.species_id !== id);
            showStatus(`Species #${id} deleted.`, false);
        } else if (res.status === 404) {
            showStatus('Species was already removed. Syncing...', false);
            await loadAllQueues();
        } else {
            const data = await res.json().catch(() => ({}));
            showStatus(data.error || 'Delete failed.', true);
            btn.disabled = false;
        }
    } catch (err) {
        console.error(err);
        showStatus('Delete failed due to a network error.', true);
        btn.disabled = false;
    }
}

async function deleteOccurrence(btn, id) {
    if (!confirm('Delete this occurrence? This cannot be undone.')) return;
    btn.disabled = true;
    try {
        const res = await fetch(`/api/submissions/occurrences/${id}`, { method: 'DELETE' });
        if (res.ok) {
            const item = btn.closest('.occurrence-item');
            const speciesCard = item?.closest('.submission-card');
            item?.remove();
            updateOccurrenceToggle(speciesCard);
            approvedOccurrencesData = approvedOccurrencesData.filter((o) => o.id !== id);
            showStatus(`Occurrence #${id} deleted.`, false);
        } else if (res.status === 404) {
            // Occurrence no longer exists in DB — reload approved data to sync UI
            showStatus('Occurrence was already removed. Syncing...', false);
            await loadAllQueues();
        } else {
            const data = await res.json().catch(() => ({}));
            showStatus(data.error || 'Delete failed.', true);
            btn.disabled = false;
        }
    } catch (err) {
        console.error(err);
        showStatus('Delete failed due to a network error.', true);
        btn.disabled = false;
    }
}

function updateOccurrenceToggle(speciesCard) {
    if (!speciesCard) return;
    const toggle = speciesCard.querySelector('.occurrence-toggle');
    const list = speciesCard.querySelector('.occurrence-list');
    if (!toggle) return;

    const items = list?.querySelectorAll('.occurrence-item') ?? [];
    const count = items.length;
    const heading = list?.querySelector('h4');

    if (count === 0) {
        toggle.textContent = 'No approved occurrences';
    } else {
        const isHidden = list && list.hasAttribute('hidden');
        toggle.textContent = isHidden
            ? `Show approved occurrences (${count})`
            : `Hide approved occurrences (${count})`;
    }

    if (heading) heading.textContent = `Approved Occurrences (${count})`;

    const emptyMsg = list?.querySelector('.queue-empty');
    if (count === 0 && !emptyMsg && list) {
        list.insertAdjacentHTML('beforeend', '<p class="queue-empty">No approved occurrences for this species.</p>');
    } else if (count > 0 && emptyMsg) {
        emptyMsg.remove();
    }
}

// ─── Card Creation ──────────────────────────────────────────────────

function parseRecipeList(value, fallbackMode) {
    if (!value) return [];
    try {
        const parsed = JSON.parse(value);
        if (Array.isArray(parsed)) {
            return parsed.map((item) => String(item ?? '').trim()).filter(Boolean);
        }
    } catch {
        // Legacy recipes store this as plain text.
    }

    const text = String(value).trim();
    if (!text) return [];
    if (fallbackMode === 'ingredients') {
        return text.split(/\s*,\s*/).map((item) => item.trim()).filter(Boolean);
    }
    return text.split(/\n+|(?<=\.)\s+/).map((item) => item.trim()).filter(Boolean);
}

function createRecipeListMarkup(items, ordered = false) {
    if (!items.length) return '<p class="queue-empty">None provided.</p>';
    const tag = ordered ? 'ol' : 'ul';
    return `
        <${tag} class="recipe-review-list">
            ${items.map((item) => `<li>${escapeHtml(item)}</li>`).join('')}
        </${tag}>
    `;
}

function formatRecipeSpecies(species = []) {
    if (!species.length) return 'No linked herbs';
    return species
        .map((s) => `${s.scientific_name}${primaryLocalName(s) ? ` (${primaryLocalName(s)})` : ''}`)
        .join(', ');
}

function createRecipeCard(recipe) {
    const card = document.createElement('article');
    card.className = 'submission-card';
    card.dataset.cardId = `recipe-${recipe.id}`;

    const creators = parseRecipeList(recipe.creators, 'creators');

    card.innerHTML = `
        <span class="status-badge recipe">Recipe</span>
        <h3 class="scientific-name">${escapeHtml(recipe.title)}</h3>

        <div class="details-grid">
            <p><strong>Recipe ID:</strong> ${recipe.id}</p>
            <p><strong>Submitted by:</strong> ${escapeHtml(recipe.submitted_by ?? '-')}</p>
            <p><strong>Creators:</strong> ${escapeHtml(creators.length ? creators.join(', ') : '-')}</p>
            <p><strong>Linked herbs:</strong> ${escapeHtml(formatRecipeSpecies(recipe.species))}</p>
        </div>

        <div class="action-group">
            <button type="button" class="btn-admin btn-edit js-preview-recipe">Preview</button>
        </div>
    `;

    card.querySelector('.js-preview-recipe').onclick = () => openRecipePreview(recipe);

    return card;
}

function getRecipePreviewDialog() {
    let dialog = document.getElementById('recipe-preview-dialog');
    if (dialog) return dialog;

    dialog = document.createElement('dialog');
    dialog.id = 'recipe-preview-dialog';
    dialog.className = 'recipe-preview-dialog';
    document.body.appendChild(dialog);

    dialog.addEventListener('click', (event) => {
        if (event.target === dialog) dialog.close();
    });

    return dialog;
}

function openRecipePreview(recipe) {
    const dialog = getRecipePreviewDialog();
    const ingredients = parseRecipeList(recipe.ingredients, 'ingredients');
    const steps = parseRecipeList(recipe.instructions, 'steps');
    const creators = parseRecipeList(recipe.creators, 'creators');

    dialog.innerHTML = `
        <div class="recipe-modal-shell">
            <div class="recipe-modal-header">
                <div>
                    <span class="status-badge recipe">Recipe</span>
                    <h2>${escapeHtml(recipe.title)}</h2>
                </div>
                <button type="button" class="modal-close js-close-recipe-modal" aria-label="Close recipe preview">
                    <iconify-icon icon="mdi:close"></iconify-icon>
                </button>
            </div>

            <div class="recipe-modal-body">
                ${recipe.image_url ? `
                    <figure class="recipe-modal-image">
                        <img src="${escapeHtml(recipe.image_url)}" alt="${escapeHtml(recipe.title)} recipe image">
                        ${recipe.image_credit ? `<figcaption>${escapeHtml(recipe.image_credit)}</figcaption>` : ''}
                    </figure>
                ` : ''}

                <div class="details-grid">
                    <p><strong>Recipe ID:</strong> ${recipe.id}</p>
                    <p><strong>Submitted by:</strong> ${escapeHtml(recipe.submitted_by ?? '-')}</p>
                    <p><strong>Creators:</strong> ${escapeHtml(creators.length ? creators.join(', ') : '-')}</p>
                    <p><strong>Linked herbs:</strong> ${escapeHtml(formatRecipeSpecies(recipe.species))}</p>
                    <p><strong>Image URL:</strong> ${escapeHtml(recipe.image_url ?? '-')}</p>
                    <p><strong>Image credit:</strong> ${escapeHtml(recipe.image_credit ?? '-')}</p>
                </div>

                <section class="uses-section">
                    <strong>Ingredients:</strong>
                    ${createRecipeListMarkup(ingredients)}
                </section>

                <section class="uses-section">
                    <strong>Steps:</strong>
                    ${createRecipeListMarkup(steps, true)}
                </section>
            </div>

            <div class="recipe-modal-actions action-group">
                <button type="button" class="btn-admin btn-post js-approve-recipe">Approve</button>
                <button type="button" class="btn-admin btn-remove js-reject-recipe">Reject</button>
            </div>
        </div>
    `;

    dialog.querySelector('.js-close-recipe-modal').onclick = () => dialog.close();

    const approveButton = dialog.querySelector('.js-approve-recipe');
    approveButton.onclick = async () => {
        const ok = await approveRecipe(approveButton, recipe.id);
        if (ok) dialog.close();
    };

    const rejectButton = dialog.querySelector('.js-reject-recipe');
    rejectButton.onclick = async () => {
        const ok = await rejectRecipe(rejectButton, recipe.id);
        if (ok) dialog.close();
    };

    dialog.showModal();
}

function createSpeciesCard(s, approvedOccurrences) {
    const isApproved = !!approvedOccurrences;
    const card = document.createElement('article');
    card.className = 'submission-card';
    card.dataset.cardId = `species-${s.id}`;
    card._speciesData = s;
    card._approvedOccurrences = approvedOccurrences;

    const hasOccurrences = isApproved && approvedOccurrences.length > 0;

    card.innerHTML = `
        <span class="status-badge species">Species</span>
        <h3 class="scientific-name">${escapeHtml(s.scientific_name)}</h3>

        <div class="details-grid">
            <p><strong>Local:</strong> ${escapeHtml(formatLocalNames(s) || '-')}</p>
            <p><strong>Family:</strong> ${escapeHtml(s.family ?? '-')}</p>
            <p><strong>Genus:</strong> ${escapeHtml(s.genus ?? '-')}</p>
            <p><strong>Submitted by:</strong> ${escapeHtml(s.submitted_by ?? '-')}</p>
            <p><strong>Image URL:</strong> ${escapeHtml(s.image_url ?? '-')}</p>
            <p><strong>Image source:</strong> ${escapeHtml(s.image_attribution ?? '-')}</p>
        </div>

        <div class="uses-section">
            <strong>Plant description:</strong> ${escapeHtml(speciesField(s.plant_description))}
        </div>

        <div class="uses-section">
            <strong>Propagation:</strong> ${escapeHtml(speciesField(s.propagation))}
        </div>

        <div class="uses-section">
            <strong>Culinary uses:</strong> ${escapeHtml(speciesField(s.culinary_uses || s.documented_use))}
        </div>

        ${isApproved ? `
            <button class="occurrence-toggle" type="button">
                ${hasOccurrences ? `Show approved occurrences (${approvedOccurrences.length})` : 'No approved occurrences'}
            </button>
            <div class="occurrence-list" ${hasOccurrences ? 'hidden' : ''}>
                <h4>Approved Occurrences (${approvedOccurrences.length})</h4>
                ${approvedOccurrences.length
                    ? approvedOccurrences.map((o) => createOccurrenceInlineMarkup(o)).join('')
                    : '<p class="queue-empty">No approved occurrences for this species.</p>'}
            </div>
        ` : ''}

        <div class="action-group">
            ${isApproved
                ? '<button type="button" class="btn-admin btn-edit js-edit-species">Edit</button><button type="button" class="btn-admin btn-delete js-delete-species">Delete</button>'
                : '<button type="button" class="btn-admin btn-post">Approve</button><button type="button" class="btn-admin btn-remove">Reject</button>'}
        </div>
    `;

    if (isApproved) {
        card.querySelector('.js-edit-species').onclick = () => renderSpeciesEditForm(card, s, approvedOccurrences);
        const btnDelete = card.querySelector('.js-delete-species');
        btnDelete.onclick = () => deleteSpecies(btnDelete, s.id);
        const toggle = card.querySelector('.occurrence-toggle');
        const list = card.querySelector('.occurrence-list');
        if (toggle && list) {
            toggle.onclick = () => {
                const isHidden = list.hasAttribute('hidden');
                const count = list.querySelectorAll('.occurrence-item').length;
                if (isHidden) {
                    list.removeAttribute('hidden');
                    toggle.textContent = count > 0 ? `Hide approved occurrences (${count})` : 'No approved occurrences';
                } else {
                    list.setAttribute('hidden', '');
                    toggle.textContent = count > 0 ? `Show approved occurrences (${count})` : 'No approved occurrences';
                }
            };
        }
    } else {
        const btnApprove = card.querySelector('.btn-post');
        const btnReject = card.querySelector('.btn-remove');
        btnApprove.onclick = () => approveSpecies(btnApprove, s.id);
        btnReject.onclick = () => rejectSpecies(btnReject, s.id);
    }

    return card;
}

function createOccurrenceCard(o) {
    const card = document.createElement('article');
    card.className = 'submission-card';
    card.dataset.cardId = `occurrence-${o.id}`;

    card.innerHTML = `
        <span class="status-badge occurrence">Occurrence</span>
        <h3 class="scientific-name">${escapeHtml(o.species?.scientific_name ?? 'Unknown species')}</h3>

        <div class="details-grid">
            <p><strong>Species ID:</strong> ${o.species_id}</p>
            <p><strong>Occurrence ID:</strong> ${o.id}</p>
            <p><strong>Municipality:</strong> ${escapeHtml(o.municipality ?? '-')}</p>
            <p><strong>Local name:</strong> ${escapeHtml(formatLocalNames(o.species) || '-')}</p>
            <p><strong>Submitted by:</strong> ${escapeHtml(o.submitted_by ?? '-')}</p>
        </div>

        <div class="action-group">
            <button class="btn-admin btn-post">Approve</button>
            <button class="btn-admin btn-remove">Reject</button>
        </div>
    `;

    const btnApprove = card.querySelector('.btn-post');
    const btnReject = card.querySelector('.btn-remove');
    btnApprove.onclick = () => approveOccurrence(btnApprove, o.id);
    btnReject.onclick = () => rejectOccurrence(btnReject, o.id);

    return card;
}

// ─── Inline Occurrence Markup (used inside approved species cards) ──

function createOccurrenceInlineMarkup(o) {
    return `
        <div class="occurrence-item" data-card-id="occurrence-${o.id}" data-occurrence-id="${o.id}">
            <div class="details-grid">
                <p><strong>Occurrence ID:</strong> ${o.id}</p>
                <p><strong>Municipality:</strong> ${escapeHtml(o.municipality ?? '-')}</p>
                <p><strong>Species ID:</strong> ${o.species_id}</p>
                <p><strong>Submitted by:</strong> ${escapeHtml(o.submitted_by ?? '-')}</p>
            </div>
            <div class="action-group">
                <button type="button" class="btn-admin btn-edit" data-action="edit-occurrence" data-occurrence-id="${o.id}">Edit</button>
                <button type="button" class="btn-admin btn-delete" data-action="delete-occurrence" data-occurrence-id="${o.id}">Delete</button>
            </div>
        </div>
    `;
}

// ─── Inline Edit Forms ──────────────────────────────────────────────

function renderSpeciesEditForm(card, s, approvedOccurrences) {
    card.innerHTML = `
        <form class="inline-edit-form">
            <div class="edit-grid">
                <label>Scientific name <span class="edit-label-note">required</span>
                    <input name="scientific_name" value="${escapeHtml(s.scientific_name ?? '')}" required>
                </label>
                <label>Local names
                    <input name="local_name" value="${escapeHtml(formatLocalNames(s))}">
                </label>
                <label>Genus <span class="edit-label-note">required</span>
                    <input name="genus" value="${escapeHtml(s.genus ?? '')}" required>
                </label>
                <label>Family <span class="edit-label-note">required</span>
                    <input name="family" value="${escapeHtml(s.family ?? '')}" required>
                </label>
                <label class="span-2">Plant description
                    <textarea name="plant_description" rows="3">${escapeHtml(s.plant_description ?? '')}</textarea>
                </label>
                <label class="span-2">Propagation
                    <textarea name="propagation" rows="3">${escapeHtml(s.propagation ?? '')}</textarea>
                </label>
                <label class="span-2">Culinary uses
                    <textarea name="culinary_uses" rows="3">${escapeHtml(s.culinary_uses ?? s.documented_use ?? '')}</textarea>
                </label>
                <label>Image URL
                    <input name="image_url" value="${escapeHtml(s.image_url ?? '')}">
                </label>
                <label>Image credit / source
                    <input name="image_attribution" value="${escapeHtml(s.image_attribution ?? '')}">
                </label>
            </div>
            <div class="action-group">
                <button type="submit" class="btn-admin btn-post">Save Changes</button>
                <button type="button" class="btn-admin btn-remove js-cancel-species-edit">Cancel</button>
            </div>
        </form>
    `;

    const form = card.querySelector('.inline-edit-form');
    form.addEventListener('submit', async (e) => {
        e.preventDefault();
        const fd = new FormData(form);
        const body = {};
        for (const [key, val] of fd.entries()) {
            body[key] = val || null;
        }

        try {
            const res = await fetch(`/api/submissions/species/${s.id}`, {
                method: 'PATCH',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify(body),
            });
            const data = await res.json().catch(() => ({}));
            if (!res.ok) {
                showStatus(data.error || 'Species edit failed.', true);
                return;
            }
            showStatus(`Species updated.`, false);
            await loadAllQueues();
        } catch (err) {
            console.error(err);
            showStatus('Species edit failed due to a network error.', true);
        }
    });

    form.querySelector('.js-cancel-species-edit').onclick = () => {
        const newCard = createSpeciesCard(s, approvedOccurrences);
        card.replaceWith(newCard);
    };
}

function renderOccurrenceEditForm(item, o) {
    item._occurrenceData = o;

    item.innerHTML = `
        <form class="inline-edit-form occurrence-edit-form">
            <div class="edit-grid">
                <label>Species ID
                    <input name="species_id" type="number" value="${o.species_id}" required>
                </label>
                <label>Municipality ID (PSGC)
                    <input name="municipality_id" type="number" value="${o.municipality_id ?? ''}" required>
                </label>
            </div>
            <div class="action-group">
                <button type="submit" class="btn-admin btn-post">Save</button>
                <button type="button" class="btn-admin btn-remove js-cancel-occurrence-edit">Cancel</button>
            </div>
        </form>
    `;

    const form = item.querySelector('.inline-edit-form');
    form.addEventListener('submit', async (e) => {
        e.preventDefault();
        const fd = new FormData(form);
        const speciesId = parseInt(fd.get('species_id'), 10);
        const municipalityId = parseInt(fd.get('municipality_id'), 10);

        if (isNaN(speciesId) || isNaN(municipalityId)) {
            showStatus('Species ID and Municipality ID must be valid numbers.', true);
            return;
        }

        try {
            const res = await fetch(`/api/submissions/occurrences/${o.id}`, {
                method: 'PATCH',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ species_id: speciesId, municipality_id: municipalityId }),
            });
            const data = await res.json().catch(() => ({}));
            if (!res.ok) {
                showStatus(data.error || 'Occurrence edit failed.', true);
                return;
            }
            showStatus(`Occurrence #${o.id} updated.`, false);
            await loadAllQueues();
        } catch (err) {
            console.error(err);
            showStatus('Occurrence edit failed due to a network error.', true);
        }
    });

    form.querySelector('.js-cancel-occurrence-edit').onclick = () => {
        const div = document.createElement('div');
        div.innerHTML = createOccurrenceInlineMarkup(o);
        const newItem = div.firstElementChild;
        item.replaceWith(newItem);
    };
}

// ─── Utils ──────────────────────────────────────────────────────────

function removeCard(cardId) {
    document.querySelector(`[data-card-id="${cardId}"]`)?.remove();
}

// ─── Filter Listeners ───────────────────────────────────────────────

document.getElementById('approved-species-filter')?.addEventListener('input', () => {
    approvedVisibleCount = APPROVED_PAGE_SIZE;
    renderApprovedQueues();
});
document.getElementById('approved-occurrence-filter')?.addEventListener('input', () => {
    approvedVisibleCount = APPROVED_PAGE_SIZE;
    renderApprovedQueues();
});

// ─── Event Delegation (inline occurrence buttons) ───────────────────

document.addEventListener('click', async (event) => {
    const clicked = event.target;
    if (!(clicked instanceof HTMLElement)) return;
    const target = clicked.closest('[data-action][data-occurrence-id]');
    if (!(target instanceof HTMLElement)) return;

    const action = target.dataset.action;
    const occurrenceId = target.dataset.occurrenceId;
    if (!action || !occurrenceId) return;

    const occ = (approvedOccurrencesData ?? []).find((o) => String(o.id) === occurrenceId);
    if (!occ) return;

    if (action === 'edit-occurrence') {
        const item = target.closest('.occurrence-item');
        if (item) renderOccurrenceEditForm(item, occ);
    }
    if (action === 'delete-occurrence') {
        await deleteOccurrence(target, occ.id);
    }
});

// ─── Boot ───────────────────────────────────────────────────────────

init();
