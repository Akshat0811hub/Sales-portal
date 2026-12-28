self.addEventListener("install", () => {
  self.skipWaiting();
});

self.addEventListener("activate", (event) => {
  event.waitUntil(self.clients.claim());
});

self.addEventListener("push", (event) => {
  let payload = {};
  try {
    payload = event.data ? event.data.json() : {};
  } catch {
    payload = { body: event.data ? event.data.text() : "" };
  }
  const title = payload.title || "Orbit Sales CRM";
  const options = {
    body: payload.body || "New update in your sales workspace",
    tag: payload.tag || "orbit-crm-alert",
    icon: "/favicon.svg",
    badge: "/favicon.svg",
    requireInteraction: true,
    renotify: true,
    vibrate: [200, 100, 200],
    data: {
      leadId: payload.leadId || "",
      url: payload.url || "/website-leads",
    },
  };
  event.waitUntil(self.registration.showNotification(title, options));
});

self.addEventListener("notificationclick", (event) => {
  event.notification.close();
  const data = event.notification.data || {};
  const leadId = data.leadId || "";
  const targetUrl =
    (data.url || "/website-leads") +
    (leadId ? "?openLead=" + encodeURIComponent(leadId) : "");
  event.waitUntil(
    self.clients
      .matchAll({ type: "window", includeUncontrolled: true })
      .then((clientList) => {
        for (const client of clientList) {
          if ("focus" in client) {
            client.focus();
            if (leadId) client.postMessage({ type: "OPEN_LEAD", leadId });
            else if (data.url) client.postMessage({ type: "OPEN_PAGE", url: data.url });
            return;
          }
        }
        if (self.clients.openWindow) return self.clients.openWindow(targetUrl);
      }),
  );
});
