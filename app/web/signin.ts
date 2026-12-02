import { create, get } from "./webauthn";
const link = new URL(location.href).searchParams.get("t");
const go = document.getElementById("go") as HTMLButtonElement, said = document.getElementById("said")!, error = document.getElementById("error")!;
const post = async (path: string, body: unknown) => { const r = await fetch(path, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) }); const j = await r.json().catch(() => ({})); if (!r.ok) throw new Error(j.error ?? "Не удалось."); return j; };
if (link) { said.textContent = "Первый вход: создайте ключ входа на этом телефоне (Face ID)."; go.textContent = "Создать ключ входа"; }
go.onclick = async () => {
  error.textContent = ""; go.disabled = true;
  try {
    if (link) await post("/auth/register/verify", { response: await create(await post("/auth/register/options", { link })) });
    else await post("/auth/login/verify", { response: await get(await post("/auth/login/options", {})) });
    location.replace("/");
  } catch (e) { error.textContent = e instanceof Error ? e.message : String(e); go.disabled = false; }
};
if ("serviceWorker" in navigator) navigator.serviceWorker.register("/sw.js").catch(() => {});
