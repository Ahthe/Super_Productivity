import type { SupabaseClient } from "@supabase/supabase-js";
import type { Document } from "../../utils/atoms/multi-document";
import type { Block } from "./timeline";
import { reconcileCanonicalSchedule, type DefaultReminderSetting } from "./canonical-schedule";
import { buildGoogleEventPayload } from "./google-sync-core";

type Snapshot = {
  stamp: string;
  owner: string;
  generation: number;
  seq: number;
  channel: "push" | "google" | "both";
  private: boolean;
  minutes: DefaultReminderSetting | null;
  documents: Document[];
  calendarBlocks: Block[];
};

export function scheduleJobs(snapshot: Snapshot, now = Date.now()) {
  const blocks = reconcileCanonicalSchedule({
    ownerId: snapshot.owner,
    pages: snapshot.documents,
    manualBlocks: snapshot.calendarBlocks,
    defaultReminder: snapshot.minutes ?? "off",
    privateTitles: snapshot.private,
  });
  return blocks.filter((b) => !b.cancelled && b.endAtMs > now).map((b) => {
    const minutes = b.effectiveReminderMinutes;
    const push = snapshot.channel !== "google" && minutes !== null && b.startAtMs >= now;
    const google = snapshot.channel === "push" ? { ...b, effectiveReminderMinutes: null } : b;
    return {
      blockId: b.blockId,
      blockRevision: snapshot.seq,
      startAtMs: b.startAtMs,
      endAtMs: b.endAtMs,
      date: b.date,
      title: b.exportTitle,
      cancelled: !push,
      remindAtMs: push ? b.startAtMs - minutes * 60000 : undefined,
      payload: buildGoogleEventPayload(google, snapshot.seq, snapshot.generation),
    };
  });
}

// The database rejects superseded snapshots and shares a checkpoint across devices.
export async function reconcileReminders(client: SupabaseClient, owner: string, current: () => boolean) {
  const { data, error } = await client.rpc("sp_schedule_snapshot");
  if (error) throw error;
  if (!data || data.owner !== owner || !current()) return;
  const result = await client.rpc("sp_commit_schedule", { p_stamp: data.stamp, p_blocks: scheduleJobs(data) });
  if (result.error) throw result.error;
}
