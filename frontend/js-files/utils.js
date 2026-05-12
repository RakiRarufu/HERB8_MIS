export async function fetchJson(url, options = {}) {
    const res = await fetch(url, options);
    const data = await res.json().catch(() => null);
    if (!res.ok) {
        const message = data?.error || `Request failed with status ${res.status}`;
        throw Object.assign(new Error(message), { status: res.status, data });
    }
    return data;
}

export async function getAuthState() {
    try {
        const user = await fetchJson("/api/auth/me");
        return { role: user?.role || "contributor", user };
    } catch {
        return { role: "not-auth", user: null };
    }
}

export function setStatus(idOrElement, message, { isError = false, timeout = 3000 } = {}) {
    const element =
        typeof idOrElement === "string"
            ? document.getElementById(idOrElement)
            : idOrElement;
    if (!element) return;

    element.textContent = message || "";
    element.style.display = message ? "block" : "none";
    element.classList.toggle("error", isError);
    element.classList.toggle("success", Boolean(message) && !isError);

    clearTimeout(element._herb8Timeout);
    if (message && timeout > 0) {
        element._herb8Timeout = setTimeout(() => {
            element.textContent = "";
            element.style.display = "none";
            element.classList.remove("error", "success");
        }, timeout);
    }
}

export function getSafeNextUrl(fallback = "/") {
    const raw = new URLSearchParams(window.location.search).get("next");
    if (!raw) return fallback;
    try {
        const url = new URL(raw, window.location.origin);
        if (url.origin !== window.location.origin) return fallback;
        return `${url.pathname}${url.search}${url.hash}`;
    } catch {
        return fallback;
    }
}

export function currentRelativeUrl() {
    return `${window.location.pathname}${window.location.search}${window.location.hash}`;
}

export function getStoredSpeciesId() {
    const id = sessionStorage.getItem("herb8.profile.speciesId");
    return id && /^\d+$/.test(id) ? id : null;
}
