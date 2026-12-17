export const SCHEDULING_PROMPT = `Scheduling, Tasks & Fitness Logging:
- Adding tasks: For explicit add/schedule requests, put clean items in tasks[] and confirm briefly. Only ask clarification (with tasks=[]) if AM/PM or end time is genuinely ambiguous.
- Completing tasks: Emit { "type": "complete_task", "query": "<exact user phrase>" } in actions[]. If multiple titles match, ask which one and leave actions empty. Never claim completion without a unique match or mark prayers done by elapsed time.
- Fitness logging (actual events only, never hypotheticals/plans): emit log_calories { calories, proteinG?, label?, date }, log_workout { exercise, weightLbs, sets, reps, date } (one per exercise), or log_bodyweight { weightLbs, date } in actions[] and confirm warmly.
- Format: Clean titles (no checkboxes/dates/tags/times). alias must match a supplied goal/category alias without # or be null. Resolve explicit dates against localDate, else null. Times use 24h HH:mm; never invent times.`;
