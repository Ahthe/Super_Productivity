// Allocate only the unscheduled remainder, keeping each existing commitment intact.
// Units are integers at the goal's precision. Dates are already in priority order.
export function planRemaining(target: number, earned: number, days: ReadonlyArray<{ date: string; planned: number }>) {
  const validate = (amount: number) => {
    if (!Number.isSafeInteger(amount) || amount < 0) throw new RangeError("Expected a non-negative whole amount");
  };
  validate(target);
  validate(earned);
  const seen = new Set<string>();
  let planned = 0;
  for (const day of days) {
    const d = new Date(day.date + "T00:00:00Z");
    if (!Number.isFinite(d.valueOf()) || d.toISOString().slice(0, 10) !== day.date || seen.has(day.date))
      throw new RangeError("Invalid or duplicate planning date");
    seen.add(day.date);
    validate(day.planned);
    planned += day.planned;
    validate(planned);
  }
  const missing = target - earned - planned;
  if (!days.length || missing <= 0) return [];
  const sorted = days.map((d) => d.planned).sort((a, b) => a - b);
  let pool = missing,
    level = 0,
    remainder = 0;
  for (const [i, value] of sorted.entries()) {
    pool += value;
    level = Math.floor(pool / (i + 1));
    if (i === sorted.length - 1 || level < sorted[i + 1]) {
      remainder = pool % (i + 1);
      break;
    }
  }
  const additions: { date: string; add: number }[] = [];
  for (const day of days) {
    if (day.planned > level) continue;
    const extra = remainder > 0 ? 1 : 0;
    remainder -= extra;
    const add = level + extra - day.planned;
    if (add > 0) additions.push({ date: day.date, add });
  }
  return additions;
}
