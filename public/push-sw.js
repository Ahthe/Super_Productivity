// Super Productivity — Phase 10B Web Push handler imported into the single Vite PWA Service Worker.
// Preserves the existing Workbox prompt update lifecycle and single SW registration untouched.

self.addEventListener("push", (event) => {
  let payload = {};
  try {
    payload = event.data ? event.data.json() : {};
  } catch {
    payload = {};
  }

  const title = typeof payload.title === "string" && payload.title.trim() ? payload.title : "Super Productivity";
  const body =
    typeof payload.body === "string" && payload.body.trim() ? payload.body : "Scheduled block starting";
  const tag = typeof payload.tag === "string" && payload.tag ? payload.tag : "sp-reminder";
  const data = {
    ownerId: typeof payload.ownerId === "string" ? payload.ownerId : "",
    date: typeof payload.date === "string" ? payload.date : "",
    blockId: typeof payload.blockId === "string" ? payload.blockId : "",
  };

  event.waitUntil(
    self.registration.showNotification(title, {
      body,
      tag,
      renotify: false,
      icon: "/icon-192.png",
      badge: "/icon-192.png",
      data,
    }),
  );
});

self.addEventListener("notificationclick", (event) => {
  event.notification.close();
  const data = event.notification.data || {};
  const params = new URLSearchParams();
  if (data.date) params.set("sp_cal_date", String(data.date));
  if (data.blockId) params.set("sp_cal_block", String(data.blockId));
  if (data.ownerId) params.set("sp_cal_owner", String(data.ownerId));
  const query = params.toString();
  const targetUrl = query ? `/?${query}` : "/";

  event.waitUntil(
    self.clients.matchAll({ type: "window", includeUncontrolled: true }).then((clients) => {
      for (const client of clients) {
        if ("focus" in client && client.url.startsWith(self.location.origin)) {
          client.postMessage({
            type: "sp-open-calendar-block",
            ownerId: data.ownerId || "",
            date: data.date || "",
            blockId: data.blockId || "",
          });
          return client.focus();
        }
      }
      if (self.clients.openWindow) {
        return self.clients.openWindow(targetUrl);
      }
      return undefined;
    }),
  );
});
