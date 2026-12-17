import { getDefaultStore } from "jotai";
import { documentsAtom } from "../../../utils/atoms/multi-document";
import { goalsAtom, progress } from "../../goals/model";
import { targetFor } from "../../goals/targets";
import { historicalActivityAtom } from "../../goals/historical-activity";
import { dateKey } from "../../pages/navigation";

export function watchMilestones() {
  const store = getDefaultStore();
  function results() {
    const goals = store.get(goalsAtom),
      now = new Date();
    return new Map(
      goals.goals
        .filter((g) => !g.archived)
        .map((g) => {
          const target = targetFor(g, "weekly", dateKey(now));
          return [
            g.id,
            !!target &&
              progress(g, goals, store.get(documentsAtom), "weekly", now, store.get(historicalActivityAtom)) >= target,
          ];
        }),
    );
  }
  let baseline = results();
  let timer = 0;
  const check = () => {
    clearTimeout(timer);
    timer = window.setTimeout(() => {
      const next = results();
      if ([...next].some(([id, hit]) => hit && baseline.get(id) === false))
        window.dispatchEvent(new Event("sp-weekly-win"));
      baseline = next;
    }, 200);
  };
  const unsub = store.sub(goalsAtom, check);
  window.addEventListener("sp-task-completed", check);
  return () => {
    clearTimeout(timer);
    unsub();
    window.removeEventListener("sp-task-completed", check);
  };
}
