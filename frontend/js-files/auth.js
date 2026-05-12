import { addNav } from "./nav.js";
import { fetchJson, getSafeNextUrl, setStatus } from "./utils.js";

const nextUrl = getSafeNextUrl("/");
const authRes = await fetch('/api/auth/me');
const data = await authRes.json().catch(() => null);

  if(!authRes.ok) {
    addNav(null, "not-auth", "auth");
  } else {
    addNav(data.user?.username, data.role || "contributor", "auth");
    window.location.href = nextUrl;
  }

document.getElementById("register-form").addEventListener("submit", async (e) => {
  e.preventDefault();

  try {
    await fetchJson("/api/auth/register", {
      method: "POST",
      headers: {
        "Content-Type": "application/json"
      },
      body: JSON.stringify({
        username: document.getElementById("reg-username").value,
        password: document.getElementById("reg-password").value
      }),
      credentials: "include"
    });
    window.location.href = nextUrl;
  } catch (err) {
    setStatus("reg-error", err.message, { isError: true });
  }
});

document.getElementById("login-form").addEventListener("submit", async (e) => {
    e.preventDefault();

    try {
      const data = await fetchJson("/api/auth/login", {
        method: "POST",
        headers: {
        "Content-Type": "application/json"
        },
        body: JSON.stringify({
        username: document.getElementById("login-username").value,
        password: document.getElementById("login-password").value
        }),
        credentials: "include"
      });
      window.location.href = nextUrl;
    } catch (err) {
      setStatus("login-error", err.message, { isError: true });
    }
});

document.querySelector(".login-btn").addEventListener('click', event => {
    changeCurrent('signup', 'login');
});

document.querySelector(".signup-btn").addEventListener('click', event => {
    changeCurrent('login', 'signup');
});

function changeCurrent(lastCurrentClass, currentClass) {
    document.querySelector(`.${lastCurrentClass}`).style.display="none";
    document.querySelector(`.${currentClass}`).style.display="block";
    document.querySelector(`.${lastCurrentClass}-btn`).classList.remove("current-btn");
    document.querySelector(`.${currentClass}-btn`).classList.add("current-btn");
}
