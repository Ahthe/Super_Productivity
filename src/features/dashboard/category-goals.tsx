import { useAtomValue } from "jotai";
import { ChevronRight, Plus } from "lucide-react";
import { useMemo, useState } from "react";
import { completedActivityDocsAtom } from "../../utils/atoms/multi-document";
import { haptic } from "../../utils/haptics";
import { Sheet } from "../goals/goals-dialog";
import { historicalActivityAtom } from "../goals/historical-activity";
import { goalsAtom } from "../goals/model";
import { activity, fmt } from "./activity";

export function CategoryGoals({
  categoryId,
  today,
  select,
  add,
}: {
  categoryId: string;
  today: string;
  select: (id: string) => void;
  add: () => void;
}) {
  const data = useAtomValue(goalsAtom);
  const docs = useAtomValue(completedActivityDocsAtom);
  const historical = useAtomValue(historicalActivityAtom);
  const [all, show] = useState(false);
  const rows = useMemo(
    () =>
      data.goals
        .filter((g) => !g.archived && g.categoryId === categoryId)
        .map((goal) => {
          const metrics = (["weekly", "monthly"] as const)
            .map((period) => activity(data, docs, today, categoryId, goal, period, historical))
            .filter((metric) => metric.target > 0);
          return (
            <button
              type="button"
              key={goal.id}
              data-goal-row={goal.id}
              className="category-goal"
              aria-label={`Open ${goal.name}`}
              onClick={() => {
                haptic("light");
                show(false);
                select(goal.id);
              }}
            >
              <strong>{goal.name}</strong>
              {!metrics.length && <small>No current target</small>}
              {metrics.map(({ period, target, total }) => (
                <span key={period}>
                  <span>
                    {period === "weekly" ? "Weekly" : "Monthly"} · {fmt(total)} / {fmt(target)} {goal.unit}
                  </span>
                  <span className="goal-track">
                    <span style={{ width: `${Math.min(100, (total / target) * 100)}%` }} />
                  </span>
                </span>
              ))}
              <ChevronRight size={15} aria-hidden="true" />
            </button>
          );
        }),
    [data, docs, historical, categoryId, today, select],
  );
  return (
    <>
      <div className="category-heading">
        <h2>Goals</h2>
        <button type="button" onClick={add} aria-label="Add goal">
          <Plus size={17} />
        </button>
      </div>
      {rows.slice(0, 3)}
      {!rows.length && (
        <button type="button" className="my-auto min-h-11" onClick={add}>
          Create your first goal
        </button>
      )}
      {rows.length > 3 && (
        <button type="button" className="category-more mt-auto min-h-11 text-sm" onClick={() => show(true)}>
          View all {rows.length}
        </button>
      )}
      {all && (
        <Sheet title="All goals" close={() => show(false)}>
          <div className="sp-scroll">{rows}</div>
        </Sheet>
      )}
    </>
  );
}
