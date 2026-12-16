import { getSyncEngine } from "../sync/engine";
import { getSupabaseClient } from "../sync/supabase";
import type { DefaultReminderSetting } from "./canonical-schedule";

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

export type AlertChannel = "google" | "push" | "both";

export type GoogleCalendarConnectionState = {
  status: "disconnected" | "connected" | "reconnect_required";
  googleCalendarSummary: string;
  defaultReminder: DefaultReminderSetting;
  privateTitles: boolean;
  alertChannel: AlertChannel;
  keepEventsOnDisconnect: boolean;
  lastSyncedAt: string | null;
  lastError: string | null;
};

export const DEFAULT_GCAL_STATE: GoogleCalendarConnectionState = {
  status: "disconnected",
  googleCalendarSummary: "Super Productivity",
  defaultReminder: 10,
  privateTitles: false,
  alertChannel: "google",
  keepEventsOnDisconnect: true,
  lastSyncedAt: null,
  lastError: null,
};

let testFeatureOverride: boolean | null = null;

/**
 * External Google Calendar integration stays strictly disabled in production until
 * OAuth credentials, encryption key, and Migration 009 are configured and reviewed.
 */
export function isGoogleCalendarFeatureEnabled(): boolean {
  if (testFeatureOverride !== null) return testFeatureOverride;
  return import.meta.env.VITE_ENABLE_GOOGLE_CALENDAR === "true";
}

export function setGoogleCalendarFeatureOverrideForTests(enabled: boolean | null): void {
  testFeatureOverride = enabled;
}

export interface GoogleCalendarClientBackend {
  loadState(): Promise<GoogleCalendarConnectionState>;
  startOAuth(args: {
    redirectUri: string;
    defaultReminder: DefaultReminderSetting;
    privateTitles: boolean;
  }): Promise<{ authorizationUrl: string; state: string }>;
  updateSettings(args: {
    defaultReminder: DefaultReminderSetting;
    privateTitles: boolean;
    alertChannel: AlertChannel;
    keepEventsOnDisconnect: boolean;
  }): Promise<void>;
  disconnect(args: { keepExportedEvents: boolean }): Promise<void>;
}

export function createSupabaseGoogleCalendarBackend(): GoogleCalendarClientBackend | null {
  const client = getSupabaseClient();
  if (!client) return null;

  return {
    async loadState(): Promise<GoogleCalendarConnectionState> {
      const { data, error } = await client
        .from("google_calendar_connections")
        .select(
          "status, google_calendar_summary, default_reminder_minutes, private_titles, alert_channel, keep_events_on_disconnect, last_synced_at, last_error",
        )
        .maybeSingle();
      if (error || !data) return DEFAULT_GCAL_STATE;
      const rem = data.default_reminder_minutes;
      const defaultReminder: DefaultReminderSetting =
        rem === 0 || rem === 5 || rem === 10 || rem === 15 || rem === 30 ? rem : "off";
      return {
        status:
          data.status === "connected" || data.status === "reconnect_required" ? data.status : "disconnected",
        googleCalendarSummary: data.google_calendar_summary || "Super Productivity",
        defaultReminder,
        privateTitles: Boolean(data.private_titles),
        alertChannel:
          data.alert_channel === "push" || data.alert_channel === "both" ? data.alert_channel : "google",
        keepEventsOnDisconnect: data.keep_events_on_disconnect !== false,
        lastSyncedAt: data.last_synced_at ?? null,
        lastError: data.last_error ?? null,
      };
    },

    async startOAuth({ redirectUri, defaultReminder, privateTitles }) {
      const { data, error } = await client.functions.invoke("google-calendar-oauth", {
        body: {
          action: "start",
          redirectUri,
          defaultReminderMinutes: defaultReminder === "off" ? null : defaultReminder,
          privateTitles,
        },
      });
      if (error || !data?.authorizationUrl) {
        throw new Error(
          await extractFunctionError(
            error as { message?: string; context?: Response } | null,
            "Could not start Google Calendar connection.",
          ),
        );
      }
      return data as { authorizationUrl: string; state: string };
    },

    async updateSettings({ defaultReminder, privateTitles, alertChannel, keepEventsOnDisconnect }) {
      const { error } = await client.rpc("sp_update_google_calendar_settings", {
        p_default_reminder_minutes: defaultReminder === "off" ? null : defaultReminder,
        p_private_titles: privateTitles,
        p_alert_channel: alertChannel,
        p_keep_events_on_disconnect: keepEventsOnDisconnect,
      });
      if (error) throw new Error(error.message);
      void getSyncEngine().syncNow().catch(() => undefined);
    },

    async disconnect({ keepExportedEvents }) {
      const { error } = await client.functions.invoke("google-calendar-oauth", {
        body: {
          action: "disconnect",
          keepExportedEvents,
        },
      });
      if (error) {
        throw new Error(
          await extractFunctionError(
            error as { message?: string; context?: Response } | null,
            "Could not disconnect Google Calendar.",
          ),
        );
      }
    },
  };
}
