import { describe, expect, it } from "vitest";
import type { Document } from "../../utils/atoms/multi-document";
import type { Block } from "../calendar/timeline";
import type { Goal } from "../goals/model";
import {
  mergeCalendarBlockRecords,
  mergeDocumentRecords,
  mergeGoalRecords,
  reconcileDocumentText,
} from "./reconcile";

describe("Phase 6.6C — Automatic three-way document & structured reconciliation", () => {
  it("Case 1: local unchanged adopts remote cleanly", () => {
    const res = reconcileDocumentText("Line 1\nLine 2", "Line 1\nLine 2", "Line 1\nLine 2\nLine 3");
    expect(res).toEqual({ kind: "remote", merged: "Line 1\nLine 2\nLine 3" });
  });

  it("Case 2: remote unchanged preserves local cleanly", () => {
    const res = reconcileDocumentText("Line 1\nLine 2", "Line 1\nEdited 2", "Line 1\nLine 2");
    expect(res).toEqual({ kind: "local", merged: "Line 1\nEdited 2" });
  });

  it("Case 3: identical local and remote edits acknowledge cleanly", () => {
    const res = reconcileDocumentText("- [ ] Walk", "- [x] Walk", "- [x] Walk");
    expect(res).toEqual({ kind: "identical", merged: "- [x] Walk" });
  });

  it("Case 4: non-overlapping edits on different lines merge automatically without conflict markers", () => {
    const base = "- Buy milk\n- Read book";
    const laptop = "- Buy milk\n- Read book\n- Go to gym";
    const phone = "- Buy milk\n- Finish reading book";

    const resFromLaptop = reconcileDocumentText(base, laptop, phone);
    const resFromPhone = reconcileDocumentText(base, phone, laptop);

    expect(resFromLaptop).toEqual({
      kind: "merged_clean",
      merged: "- Buy milk\n- Finish reading book\n- Go to gym",
    });
    expect(resFromPhone).toEqual({
      kind: "merged_clean",
      merged: "- Buy milk\n- Finish reading book\n- Go to gym",
    });
  });

  it("Case 4b: both devices appending distinct new lines at end of document preserves both deterministically", () => {
    const base = "- Buy milk";
    const laptop = "- Buy milk\n- Go to gym";
    const phone = "- Buy milk\n- Walk dog";

    const fromLaptop = reconcileDocumentText(base, laptop, phone);
    const fromPhone = reconcileDocumentText(base, phone, laptop);

    expect(fromLaptop.kind).toBe("merged_clean");
    expect(fromPhone.kind).toBe("merged_clean");
    expect(fromLaptop.merged).toBe(fromPhone.merged);
    expect(fromLaptop.merged).toContain("- Go to gym");
    expect(fromLaptop.merged).toContain("- Walk dog");
  });

  it("Case 4c: both devices writing offline on an empty page preserves both texts cleanly", () => {
    const fromLaptop = reconcileDocumentText("", "Laptop offline note", "Phone online note");
    const fromPhone = reconcileDocumentText("", "Phone online note", "Laptop offline note");

    expect(fromLaptop.kind).toBe("merged_clean");
    expect(fromPhone.kind).toBe("merged_clean");
    expect(fromLaptop.merged).toBe(fromPhone.merged);
    expect(fromLaptop.merged).toContain("Laptop offline note");
    expect(fromLaptop.merged).toContain("Phone online note");
  });

  it("Case 4d: non-overlapping intra-line edits and dual-append on the same line merge cleanly", () => {
    const prefixSuffix = reconcileDocumentText("Read book", "Read book today", "Finish Read book");
    expect(prefixSuffix).toEqual({
      kind: "merged_clean",
      merged: "Finish Read book today",
    });

    const dualAppendA = reconcileDocumentText("Notes:", "Notes: laptop item", "Notes: phone item");
    const dualAppendB = reconcileDocumentText("Notes:", "Notes: phone item", "Notes: laptop item");
    expect(dualAppendA.kind).toBe("merged_clean");
    expect(dualAppendA.merged).toBe(dualAppendB.merged);
    expect(dualAppendA.merged).toContain("laptop item");
    expect(dualAppendA.merged).toContain("phone item");
  });

  it("Case 5: overlapping same-line edits converge deterministically across devices and return alternate for Recovery History", () => {
    const base = "- Plan trip to Paris";
    const laptop = "- Plan trip to Tokyo";
    const phone = "- Plan trip to Kyoto";

    const fromLaptop = reconcileDocumentText(base, laptop, phone);
    const fromPhone = reconcileDocumentText(base, phone, laptop);

    expect(fromLaptop.kind).toBe("merged_with_recovery");
    expect(fromPhone.kind).toBe("merged_with_recovery");
    // Exact identical canonical winner regardless of which device reconciles!
    expect(fromLaptop.merged).toBe(fromPhone.merged);
    expect(fromLaptop.merged).not.toContain("<<<<<<<");
    expect(fromLaptop.merged).not.toContain("Cloud version");
    if (fromLaptop.kind === "merged_with_recovery" && fromPhone.kind === "merged_with_recovery") {
      expect(fromLaptop.alternate).toBe(fromPhone.alternate);
      expect(new Set([fromLaptop.merged, fromLaptop.alternate])).toEqual(new Set([laptop, phone]));
    }
  });

  it("Case 5b: task completion on one device + task text edit on the same line on another merges cleanly", () => {
    const base = "- [ ] Walk 5,000 steps";
    const laptop = "- [x] Walk 5,000 steps";
    const phone = "- [ ] Walk 7,500 steps #gym";

    const res = reconcileDocumentText(base, laptop, phone);
    expect(res).toEqual({
      kind: "merged_clean",
      merged: "- [x] Walk 7,500 steps #gym",
    });
  });

  it("Case 7: independent task completion on both devices merges completed map without duplicating credit", () => {
    const local: Document = {
      id: "doc-1",
      content: "- [x] Walk 5,000 steps",
      lastModified: 200,
      completed: {
        "task-1": { date: "2026-12-14", categoryId: "gym", title: "Walk 5,000 steps" },
      },
    };
    const remote: Document = {
      id: "doc-1",
      content: "- [x] Walk 5,000 steps",
      lastModified: 180,
      completed: {
        "task-1": { date: "2026-12-14", categoryId: "gym", title: "Walk 5,000 steps" },
      },
    };

    const merged = mergeDocumentRecords(local, remote, "- [x] Walk 5,000 steps");
    expect(Object.keys(merged.completed ?? {})).toEqual(["task-1"]);
    expect(merged.completed?.["task-1"]?.date).toBe("2026-12-14");
  });

  it("Structured reconciliation merges Goal targetHistory by version ID and preserves Calendar Block taskId", () => {
    const localGoal: Goal = {
      id: "g-1",
      categoryId: "gym",
      name: "Walking",
      alias: "walking",
      method: "Quantity",
      unit: "steps",
      weekly: 40000,
      targetHistory: [
        { id: "v1", goalId: "g-1", period: "weekly", amount: 35000, from: "2026-12-01" },
        { id: "v2", goalId: "g-1", period: "weekly", amount: 40000, from: "2026-12-14" },
      ],
    };
    const remoteGoal: Goal = {
      id: "g-1",
      categoryId: "gym",
      name: "Walking",
      alias: "walking",
      method: "Quantity",
      unit: "steps",
      weekly: 35000,
      targetHistory: [
        { id: "v1", goalId: "g-1", period: "weekly", amount: 35000, from: "2026-12-01" },
        { id: "v3", goalId: "g-1", period: "monthly", amount: 140000, from: "2026-12-10" },
      ],
    };

    const mergedGoal = mergeGoalRecords(localGoal, remoteGoal);
    expect(mergedGoal.targetHistory?.map((v) => v.id)).toEqual(["v1", "v3", "v2"]);

    const localBlock: Block = { id: "b-1", title: "Walk", date: "2026-12-14", start: 420, end: 480 };
    const remoteBlock: Block = {
      id: "b-1",
      taskId: "task-walk-1",
      title: "Walk",
      date: "2026-12-14",
      start: 360,
      end: 420,
    };
    const mergedBlock = mergeCalendarBlockRecords(localBlock, remoteBlock);
    expect(mergedBlock.taskId).toBe("task-walk-1");
    expect(mergedBlock.start).toBe(420);
  });
});
