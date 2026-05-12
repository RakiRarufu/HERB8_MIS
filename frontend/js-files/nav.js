import { getStoredSpeciesId } from "./utils.js";

export async function addNav(username, authType, current) {
    let content = "";

    // Helper to add 'current' class
    const isCurrent = (page) => current === page ? 'current' : '';
    const storedSpeciesId = getStoredSpeciesId();
    const profileLink = storedSpeciesId
        ? `<a href="profile.html?id=${encodeURIComponent(storedSpeciesId)}" class="splash js-btn ${isCurrent('profile')}">Profile</a>`
        : "";

    const searchMarkup = `
        <span class="search-wrapper">
            <input
                type="search"
                placeholder="Search for a herb"
                class="search js-herb-search"
                autocomplete="off"
            />
            <button class="search-button js-herb-search-submit" type="button" aria-label="Search herbs">
                <img src="search.png" alt="">
            </button>
            <ul class="search-results js-herb-search-results" hidden></ul>
        </span>
    `;

    if(authType === 'not-auth')
        content = `
            <nav id="not-auth">
                <div class="nav-main">
                    <h1 class="splash nav-brand">HERB8</h1>
                    <div class="nav-links">
                        <a href="/" class="splash js-btn ${isCurrent('atlas')}">Atlas</a>
                        ${profileLink}
                        <a href="insights.html" class="splash js-btn ${isCurrent('insights')}">Insights</a>
                    </div>
                    <div class="nav-actions">
                        <a href="auth.html" class="splash js-btn ${isCurrent('auth')}">Log In</a>
                    </div>
                </div>
                <div class="nav-search">${searchMarkup}</div>
            </nav>
        `;
    else if (authType === 'contributor')
        content = `
            <nav id="auth-contributor">
                <div class="nav-main">
                    <h1 class="splash nav-brand">HERB8</h1>
                    <div class="nav-links">
                        <a href="/" class="splash js-btn ${isCurrent('atlas')}">Atlas</a>
                        ${profileLink}
                        <a href="insights.html" class="splash js-btn ${isCurrent('insights')}">Insights</a>
                        <a href="contribute.html" class="splash js-btn ${isCurrent('contribute')}">Contribute</a>
                    </div>
                    <div class="nav-actions">
                        <p class="splash">${username}</p>
                        <button id="logout" class="splash js-btn" type="button">Log Out</button>
                    </div>
                </div>
                <div class="nav-search">${searchMarkup}</div>
            </nav>
        `
    else
        content =  `
            <nav id="auth-admin">
                <div class="nav-main">
                    <h1 class="splash nav-brand">HERB8</h1>
                    <div class="nav-links">
                        <a href="/" class="splash js-btn ${isCurrent('atlas')}">Atlas</a>
                        ${profileLink}
                        <a href="insights.html" class="splash js-btn ${isCurrent('insights')}">Insights</a>
                        <a href="contribute.html" class="splash js-btn ${isCurrent('contribute')}">Contribute</a>
                        <a href="admin.html" class="splash js-btn ${isCurrent('admin')}">Admin</a>
                    </div>
                    <div class="nav-actions">
                        <p class="splash" id="username">${username} (Admin)</p>
                        <button id="logout" class="splash js-btn" type="button">Log Out</button>
                    </div>
                </div>
                <div class="nav-search">${searchMarkup}</div>
            </nav>
        `
    
    // const bodyElement = document.body;
    // const bodyContent = bodyElement.innerHTML;
    // bodyElement.innerHTML = content + bodyContent;

    const navPlaceholder = document.getElementById("nav-placeholder");
        if (navPlaceholder) {
            navPlaceholder.innerHTML = content;
        } else {
            const div = document.createElement('div');
            div.innerHTML = content;
            document.body.prepend(div);
    }

    if(authType != 'not-auth') {
        document.querySelector("#logout").addEventListener('click', async () => {
            const res = await fetch('/api/auth/logout', {
                method: 'POST'
            });

            if(!res.ok) {
                return;
            }

            window.location.href = "/";
        });
    }

    wireHerbSearch();
}

function wireHerbSearch() {
    const input = document.querySelector(".js-herb-search");
    const submit = document.querySelector(".js-herb-search-submit");
    const results = document.querySelector(".js-herb-search-results");
    if (!input || !results) return;

    let debounceId = null;
    let lastQuery = "";
    let currentResults = [];

    const goToFirstMatch = () => {
        if (currentResults.length > 0) {
            window.location.href = `profile.html?id=${currentResults[0].id}`;
        }
    };

    const renderResults = (items) => {
        results.innerHTML = "";
        if (items.length === 0) {
            const li = document.createElement("li");
            li.className = "search-result-empty";
            li.textContent = "No herbs found";
            results.append(li);
            results.hidden = false;
            return;
        }
        for (const item of items) {
            const li = document.createElement("li");
            const a = document.createElement("a");
            a.href = `profile.html?id=${item.id}`;
            a.className = "search-result";
            const sci = document.createElement("span");
            sci.className = "search-result-sci";
            sci.textContent = item.scientific_name || "Unknown";
            a.append(sci);
            if (item.local_name) {
                const local = document.createElement("span");
                local.className = "search-result-local";
                local.textContent = item.local_name;
                a.append(local);
            }
            li.append(a);
            results.append(li);
        }
        results.hidden = false;
    };

    const runSearch = async (query) => {
        if (query.length < 2) {
            currentResults = [];
            results.hidden = true;
            results.innerHTML = "";
            return;
        }
        try {
            const res = await fetch(`/api/species?search=${encodeURIComponent(query)}&limit=8`);
            if (!res.ok) throw new Error(`Search failed: ${res.status}`);
            const data = await res.json();
            if (query !== lastQuery) return; // a newer query already fired
            currentResults = Array.isArray(data) ? data : [];
            renderResults(currentResults);
        } catch (err) {
            console.error("Herb search failed:", err);
        }
    };

    input.addEventListener("input", () => {
        const query = input.value.trim();
        lastQuery = query;
        clearTimeout(debounceId);
        debounceId = setTimeout(() => runSearch(query), 200);
    });

    input.addEventListener("focus", () => {
        if (results.children.length > 0) results.hidden = false;
    });

    input.addEventListener("keydown", (event) => {
        if (event.key === "Enter") {
            event.preventDefault();
            goToFirstMatch();
        } else if (event.key === "Escape") {
            results.hidden = true;
        }
    });

    submit?.addEventListener("click", (event) => {
        event.preventDefault();
        goToFirstMatch();
    });

    document.addEventListener("click", (event) => {
        if (!results.contains(event.target) && event.target !== input) {
            results.hidden = true;
        }
    });
}
