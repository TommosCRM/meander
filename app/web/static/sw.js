// The service worker: it keeps nothing of the plan (the plan is live), and shows a push.
self.addEventListener("install", () => self.skipWaiting());
self.addEventListener("activate", (e) => e.waitUntil(self.clients.claim()));
self.addEventListener("push", (e) => {
  let p = { title: "Meander", body: "" };
  try { p = e.data.json(); } catch {}
  e.waitUntil(self.registration.showNotification(p.title || "Meander", { body: p.body, icon: "/icons/icon-192.png", badge: "/icons/icon-192.png", tag: "plan", renotify: true }));
});
self.addEventListener("notificationclick", (e) => {
  e.notification.close();
  e.waitUntil(self.clients.matchAll({ type: "window" }).then((all) => (all[0] ? all[0].focus() : self.clients.openWindow("/"))));
});
