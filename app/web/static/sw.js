// The service worker: it keeps nothing of the plan (the plan is live), and shows a push.
self.addEventListener("install", () => self.skipWaiting());
self.addEventListener("activate", (e) => e.waitUntil(self.clients.claim()));
self.addEventListener("push", (e) => {
  let p = { title: "Meander", body: "" };
  try { p = e.data.json(); } catch {}
  e.waitUntil(self.registration.showNotification(p.title || "Meander", { body: p.body, icon: "/icons/icon-192.png", badge: "/icons/icon-192.png", tag: p.tag || "plan", renotify: true, data: { url: p.url || "/" } }));
});
self.addEventListener("notificationclick", (e) => {
  e.notification.close();
  const url = e.notification.data?.url || "/";
  if (/^https?:\/\//i.test(url)) {
    e.waitUntil(self.clients.openWindow(url));
    return;
  }
  const question = new URLSearchParams(url.split("?")[1] ?? "").get("q");
  e.waitUntil(self.clients.matchAll({ type: "window" }).then((all) => {
    if (!all[0]) return self.clients.openWindow(url);
    if (question) all[0].postMessage({ question });
    return all[0].focus();
  }));
});
