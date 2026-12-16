import { getOrCreateDeviceId, getSyncEngine } from "../sync/engine";
import { getSupabaseClient } from "../sync/supabase";

async function extractFunctionError(error: { message?: string; context?: Response } | null, fallback: string): Promise<string> {
  if (!error) return fallback;
  try {
    if (error.context && typeof error.context.clone === "function") {
      const payload = (await error.context.clone().json()) as { error?: string };
      if (typeof payload?.error === "string" && payload.error.trim()) {
        return payload.error.trim();
      }
    }
  } catch {
    // Fall back to standard message
  }
  return error.message || fallback;
}

async function waitForServiceWorkerReady(timeoutMs = 8000): Promise<ServiceWorkerRegistration> {
  const existing = await navigator.serviceWorker.getRegistration();
  if (existing?.active) return existing;
  return await Promise.race([
    navigator.serviceWorker.ready,
    new Promise<never>((_, reject) => {
      window.setTimeout(
        () => reject(new Error("Background service worker is still starting up. Reload once and try again.")),
        timeoutMs,
      );
    }),
  ]);
}

export type PushEnvironmentCapability =
  | { supported: true; reason: "ready" }
  | { supported: false; reason: "ios_install_required" | "insecure_context" | "unsupported" };

export type DevicePushStatus = {
  capability: PushEnvironmentCapability;
  permission: NotificationPermission | "unsupported";
  enabledOnThisDevice: boolean;
  endpoint: string | null;
  showTitleOnLockScreen: boolean;
};

let testFeatureOverride: boolean | null = null;

/**
 * Web Push remains strictly disabled in production until VAPID keys,
 * Edge Function cron scheduler, and Migration 010 are configured and reviewed.
 */
export function isWebPushFeatureEnabled(): boolean {
  if (testFeatureOverride !== null) return testFeatureOverride;
  return import.meta.env.VITE_ENABLE_WEB_PUSH === "true";
}

export function setWebPushFeatureOverrideForTests(enabled: boolean | null): void {
  testFeatureOverride = enabled;
}

export function detectIosNeedsHomeScreenInstall(env?: {
  userAgent?: string;
  standalone?: boolean;
  maxTouchPoints?: number;
}): boolean {
  const ua = env?.userAgent ?? (typeof navigator !== "undefined" ? navigator.userAgent : "");
  const maxTouchPoints = env?.maxTouchPoints ?? (typeof navigator !== "undefined" ? navigator.maxTouchPoints : 0);
  const isIos = /iPhone|iPad|iPod/i.test(ua) || (/Macintosh/i.test(ua) && maxTouchPoints > 1);
  if (!isIos) return false;
  const standalone =
    env?.standalone ??
    (typeof window !== "undefined" &&
      (window.matchMedia?.("(display-mode: standalone)").matches ||
        Boolean((navigator as Navigator & { standalone?: boolean }).standalone)));
  return !standalone;
}

export function detectPushCapability(env?: {
  isSecureContext?: boolean;
  hasServiceWorker?: boolean;
  hasPushManager?: boolean;
  hasNotification?: boolean;
  userAgent?: string;
  standalone?: boolean;
  maxTouchPoints?: number;
}): PushEnvironmentCapability {
  if (detectIosNeedsHomeScreenInstall(env)) {
    return { supported: false, reason: "ios_install_required" };
  }
  const secure = env?.isSecureContext ?? (typeof window !== "undefined" ? window.isSecureContext : false);
  if (!secure) {
    return { supported: false, reason: "insecure_context" };
  }
  const hasSw = env?.hasServiceWorker ?? (typeof navigator !== "undefined" && "serviceWorker" in navigator);
  const hasPush = env?.hasPushManager ?? (typeof window !== "undefined" && "PushManager" in window);
  const hasNotif = env?.hasNotification ?? (typeof window !== "undefined" && "Notification" in window);
  if (!hasSw || !hasPush || !hasNotif) {
    return { supported: false, reason: "unsupported" };
  }
  return { supported: true, reason: "ready" };
}

export function urlBase64ToUint8Array(base64String: string): Uint8Array<ArrayBuffer> {
  const padding = "=".repeat((4 - (base64String.length % 4)) % 4);
  const base64 = (base64String + padding).replace(/-/g, "+").replace(/_/g, "/");
  const rawData = atob(base64);
  const buffer = new ArrayBuffer(rawData.length);
  const outputArray = new Uint8Array(buffer);
  for (let i = 0; i < rawData.length; i++) {
    outputArray[i] = rawData.charCodeAt(i);
  }
  return outputArray;
}

export interface WebPushClientBackend {
  getDeviceStatus(): Promise<DevicePushStatus>;
  enableOnThisDevice(options: { showTitleOnLockScreen: boolean }): Promise<DevicePushStatus>;
  disableOnThisDevice(reason?: string): Promise<DevicePushStatus>;
  sendTestNotification(endpoint: string): Promise<void>;
}

function arrayBufferToBase64Url(buf: ArrayBuffer | null): string {
  if (!buf) return "";
  const bytes = new Uint8Array(buf);
  let bin = "";
  for (const b of bytes) bin += String.fromCharCode(b);
  return btoa(bin).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");
}

export function createSupabaseWebPushBackend(): WebPushClientBackend {
  const vapidPublicKey = String(import.meta.env.VITE_WEB_PUSH_VAPID_PUBLIC_KEY ?? "").trim();

  return {
    async getDeviceStatus(): Promise<DevicePushStatus> {
      const capability = detectPushCapability();
      const permission: NotificationPermission | "unsupported" =
        typeof Notification !== "undefined" ? Notification.permission : "unsupported";
      if (!capability.supported) {
        return {
          capability,
          permission,
          enabledOnThisDevice: false,
          endpoint: null,
          showTitleOnLockScreen: false,
        };
      }
      try {
        const reg = await navigator.serviceWorker.getRegistration();
        const sub = await reg?.pushManager.getSubscription();
        const client = getSupabaseClient();
        const registered = sub && client && permission === "granted"
          ? await client.from("push_subscriptions").select("show_title_on_lockscreen")
              .eq("endpoint", sub.endpoint).eq("active", true).maybeSingle()
          : null;
        return {
          capability,
          permission,
          enabledOnThisDevice: Boolean(registered?.data),
          endpoint: sub?.endpoint ?? null,
          showTitleOnLockScreen: Boolean(registered?.data?.show_title_on_lockscreen),
        };
      } catch {
        return {
          capability,
          permission,
          enabledOnThisDevice: false,
          endpoint: null,
          showTitleOnLockScreen: false,
        };
      }
    },

    async enableOnThisDevice({ showTitleOnLockScreen }): Promise<DevicePushStatus> {
      const capability = detectPushCapability();
      if (!capability.supported) {
        throw new Error("Push notifications are not supported on this device.");
      }
      if (!vapidPublicKey) {
        throw new Error("Push notifications are not configured on this server yet (missing VAPID public key).");
      }
      const client = getSupabaseClient();
      if (!client) {
        throw new Error("Sign in with cloud sync configured to enable device notifications.");
      }

      // Ask permission ONLY here — never automatically on page load!
      const permission = await Notification.requestPermission();
      if (permission !== "granted") {
        return {
          capability,
          permission,
          enabledOnThisDevice: false,
          endpoint: null,
          showTitleOnLockScreen,
        };
      }

      // Reuse the existing single Vite PWA Service Worker registration
      const reg = await waitForServiceWorkerReady();
      const expectedKey = urlBase64ToUint8Array(vapidPublicKey);
      let existing = await reg.pushManager.getSubscription();
      if (existing?.options?.applicationServerKey) {
        const currentKey = arrayBufferToBase64Url(existing.options.applicationServerKey);
        if (currentKey && currentKey !== vapidPublicKey) {
          await existing.unsubscribe().catch(() => undefined);
          existing = null;
        }
      }
      const sub =
        existing ??
        (await reg.pushManager.subscribe({
          userVisibleOnly: true,
          applicationServerKey: expectedKey,
        }));

      const p256dh = arrayBufferToBase64Url(sub.getKey("p256dh"));
      const authSecret = arrayBufferToBase64Url(sub.getKey("auth"));
      const { error } = await client.rpc("sp_register_push_subscription", {
        p_device_id: getOrCreateDeviceId(),
        p_endpoint: sub.endpoint,
        p_p256dh: p256dh,
        p_auth_secret: authSecret,
        p_user_agent: navigator.userAgent,
        p_show_title_on_lockscreen: showTitleOnLockScreen,
      });
      if (error) {
        throw new Error(error.message);
      }
      void getSyncEngine().syncNow().catch(() => undefined);

      return {
        capability,
        permission,
        enabledOnThisDevice: true,
        endpoint: sub.endpoint,
        showTitleOnLockScreen,
      };
    },

    async disableOnThisDevice(reason = "user_disabled"): Promise<DevicePushStatus> {
      const capability = detectPushCapability();
      const permission: NotificationPermission | "unsupported" =
        typeof Notification !== "undefined" ? Notification.permission : "unsupported";
      const client = getSupabaseClient();
      let endpoint: string | null = null;
      if (capability.supported) {
        try {
          const reg = await navigator.serviceWorker.getRegistration();
          const sub = await reg?.pushManager.getSubscription();
          if (sub) {
            endpoint = sub.endpoint;
            await sub.unsubscribe();
          }
        } catch {
          // Best-effort browser unsubscribe
        }
      }
      if (client) {
        await client.rpc("sp_unregister_push_subscription", {
          p_endpoint: endpoint,
          p_device_id: getOrCreateDeviceId(),
          p_reason: reason,
        });
      }
      return {
        capability,
        permission,
        enabledOnThisDevice: false,
        endpoint: null,
        showTitleOnLockScreen: false,
      };
    },

    async sendTestNotification(endpoint: string): Promise<void> {
      const client = getSupabaseClient();
      if (!client) throw new Error("Cloud sync is not configured.");
      const { error } = await client.functions.invoke("web-push-dispatch", {
        body: { action: "send_test", endpoint },
      });
      if (error) {
        throw new Error(
          await extractFunctionError(error as { message?: string; context?: Response }, "Could not send test notification."),
        );
      }
    },
  };
}

/**
 * Best-effort detachment of this device's Web Push subscription on sign-out, account reset,
 * or account switch so another user on this device never receives prior account alerts.
 */
export async function detachDevicePushSubscription(reason: "sign_out" | "account_reset" | "account_switch"): Promise<void> {
  if (!isWebPushFeatureEnabled()) return;
  try {
    await createSupabaseWebPushBackend().disableOnThisDevice(reason);
  } catch {
    // Non-blocking cleanup
  }
}
