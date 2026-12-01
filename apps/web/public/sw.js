/**
 * dx's service worker: it exists so the installed app and the browser can
 * receive push notifications while no dx tab is open. It caches nothing —
 * the app is served fresh over the network, as it is without a worker.
 *
 * Plain JavaScript on purpose: the browser loads this file as-is from the
 * origin root, so it is never bundled and carries no dependencies.
 */

/** A push whose payload dx could not read still tells the person something. */
const FALLBACK = {
  title: "dx",
  body: "Something happened in one of your Threads.",
  url: "/",
  tag: "dx",
};

/**
 * An ask the notification carries, such as an alert to acknowledge: a
 * button per choice, each with a signed token that answers for this person
 * without signing in. Only dx's own origin receives a token.
 */
const askOf = (value) => {
  if (!value || typeof value !== "object") return undefined;
  if (!Array.isArray(value.choices) || typeof value.answerUrl !== "string")
    return undefined;
  let answerUrl;
  try {
    answerUrl = new URL(value.answerUrl, self.location.origin);
  } catch {
    return undefined;
  }
  if (answerUrl.origin !== self.location.origin) return undefined;
  const tokens =
    value.tokens && typeof value.tokens === "object" ? value.tokens : {};
  const choices = value.choices.filter(
    (choice) =>
      choice &&
      typeof choice.id === "string" &&
      typeof choice.label === "string" &&
      typeof tokens[choice.id] === "string",
  );
  if (choices.length === 0) return undefined;
  return {
    choices: choices.map(({ id, label }) => ({ id, label })),
    answerUrl: answerUrl.href,
    tokens: Object.fromEntries(choices.map(({ id }) => [id, tokens[id]])),
  };
};

const payloadOf = (event) => {
  if (!event.data) return FALLBACK;
  try {
    const data = event.data.json();
    const ask = askOf(data.ask);
    return {
      title: typeof data.title === "string" ? data.title : FALLBACK.title,
      body: typeof data.body === "string" ? data.body : FALLBACK.body,
      url: typeof data.url === "string" ? data.url : FALLBACK.url,
      tag: typeof data.tag === "string" ? data.tag : FALLBACK.tag,
      ...(ask === undefined ? {} : { ask }),
    };
  } catch {
    return FALLBACK;
  }
};

self.addEventListener("install", () => {
  // A new worker takes over at once; there is no cache to migrate.
  self.skipWaiting();
});

self.addEventListener("activate", (event) => {
  event.waitUntil(self.clients.claim());
});

// Declared so the browser treats dx as installable; every request goes to the
// network exactly as it would without a service worker.
self.addEventListener("fetch", () => {});

self.addEventListener("push", (event) => {
  const payload = payloadOf(event);
  event.waitUntil(
    self.registration.showNotification(payload.title, {
      body: payload.body,
      tag: payload.tag,
      icon: "/icon-192.png",
      badge: "/icon-192.png",
      // The tag collapses repeats; renotify alerts again for a new event in
      // the same Thread instead of silently replacing the last one.
      renotify: true,
      // A button per choice of an ask. Browsers without action buttons
      // (iOS) open the Thread on a tap, where the ask shows too.
      ...(payload.ask === undefined
        ? {}
        : {
            actions: payload.ask.choices.map((choice) => ({
              action: choice.id,
              title: choice.label,
            })),
          }),
      data: {
        url: payload.url,
        ...(payload.ask === undefined ? {} : { ask: payload.ask }),
      },
    }),
  );
});

/**
 * Answers the ask with the button's token, then replaces the notification
 * with how it ended. Nothing opens: the person stays where they were.
 */
const answerFromNotification = async (notification, choice) => {
  const ask = notification.data.ask;
  let body = "Your answer didn't reach dx. Open the Thread to try again.";
  try {
    const response = await fetch(ask.answerUrl, {
      method: "POST",
      credentials: "omit",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ token: ask.tokens[choice] }),
    });
    // dx answers 200 with { answered, message }, and 400 with { message }
    // for a token that no longer works; anything else keeps the fallback.
    if (response.ok || response.status === 400) {
      const result = await response.json().catch(() => ({}));
      const said = typeof result.message === "string" ? result.message : null;
      if (response.ok && result.answered === true)
        body = choice === "acknowledge" ? "Acknowledged." : "Answered.";
      else if (response.ok) body = said ?? "Already handled.";
      else if (said !== null) body = said;
    }
  } catch {
    // The fallback text above.
  }
  await self.registration.showNotification(notification.title, {
    body,
    tag: notification.tag,
    icon: "/icon-192.png",
    badge: "/icon-192.png",
    data: { url: notification.data.url },
  });
};

/**
 * How long a dx window has to answer before the worker navigates it instead.
 * A current window answers at once; a window still loading, or one running
 * a dx from before this worker, may never answer.
 */
const ROUTE_ANSWER_MS = 3000;

/**
 * Asks a running dx window to change route itself, which keeps the app, its
 * session, and its place. `in-app-navigation.ts` answers.
 */
const routeInWindow = (client, url) =>
  new Promise((resolve) => {
    const channel = new MessageChannel();
    const timer = setTimeout(() => resolve(false), ROUTE_ANSWER_MS);
    channel.port1.onmessage = (event) => {
      clearTimeout(timer);
      resolve(event.data?.handled === true);
    };
    client.postMessage({ type: "dx:navigate", url }, [channel.port2]);
  });

self.addEventListener("notificationclick", (event) => {
  event.notification.close();
  // A choice's button answers the ask in place.
  const tokens = event.notification.data?.ask?.tokens;
  if (event.action && tokens && typeof tokens[event.action] === "string") {
    event.waitUntil(answerFromNotification(event.notification, event.action));
    return;
  }
  const target = new URL(
    event.notification.data?.url ?? "/",
    self.location.origin,
  );
  event.waitUntil(
    (async () => {
      const clients = await self.clients.matchAll({
        type: "window",
        includeUncontrolled: true,
      });
      // Reuse a dx window when one is open: the person keeps their session,
      // their sidebar, and their place.
      for (const client of clients) {
        if (new URL(client.url).origin !== target.origin) continue;
        // Raising the window needs the click's user activation, which some
        // browsers withhold; the window still goes where the notification
        // pointed.
        await client.focus().catch(() => {});
        if (await routeInWindow(client, target.href)) return;
        if (client.url === target.href) return;
        // Loading the page again is the fallback: slower, but it arrives.
        const navigated = await client
          .navigate(target.href)
          .then(() => true)
          .catch(() => false);
        if (navigated) return;
      }
      await self.clients.openWindow(target.href).catch(() => {});
    })(),
  );
});

/**
 * A push service may replace a subscription on its own. The worker takes the
 * new one and re-registers it, so pushes keep arriving without the person
 * opening dx.
 */
self.addEventListener("pushsubscriptionchange", (event) => {
  event.waitUntil(
    (async () => {
      const applicationServerKey =
        event.oldSubscription?.options?.applicationServerKey;
      if (!applicationServerKey) return;
      const subscription = await self.registration.pushManager.subscribe({
        userVisibleOnly: true,
        applicationServerKey,
      });
      const json = subscription.toJSON();
      await fetch("/v1/notifications/push/devices", {
        method: "POST",
        credentials: "include",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          endpoint: json.endpoint,
          keys: json.keys,
          label: "This browser",
        }),
      });
    })(),
  );
});
