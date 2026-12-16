import webpush from "npm:web-push@3.6.7";

// Use the subscription keys to encrypt the payload before it leaves the worker.
export async function deliver(
  subscription: { endpoint: string; p256dh: string; authSecret: string },
  payload: Record<string, string>,
  env: { VAPID_PUBLIC_KEY: string; VAPID_PRIVATE_KEY: string; VAPID_SUBJECT: string },
  fetchImpl: typeof fetch,
  ttl: number,
): Promise<{ ok: true } | { ok: false; status: number; error: string }> {
  try {
    const url = new URL(subscription.endpoint);
    const allowed = ["fcm.googleapis.com", "updates.push.services.mozilla.com", "web.push.apple.com"];
    if (url.protocol !== "https:" || url.port || url.username || url.password ||
        !(allowed.includes(url.hostname) || url.hostname.endsWith(".notify.windows.com"))) {
      return { ok: false, status: 400, error: "Unsupported push provider" };
    }
    const request = webpush.generateRequestDetails({
      endpoint: subscription.endpoint,
      keys: { p256dh: subscription.p256dh, auth: subscription.authSecret },
    }, JSON.stringify(payload), {
      TTL: ttl, urgency: "high", contentEncoding: "aes128gcm",
      vapidDetails: { subject: env.VAPID_SUBJECT, publicKey: env.VAPID_PUBLIC_KEY, privateKey: env.VAPID_PRIVATE_KEY },
    });
    const res = await fetchImpl(subscription.endpoint, {
      method: "POST", headers: request.headers, body: new Uint8Array(request.body), redirect: "error",
    });
    return res.ok ? { ok: true } : { ok: false, status: res.status, error: "Push provider rejected delivery" };
  } catch {
    return { ok: false, status: 503, error: "Push delivery failed" };
  }
}
