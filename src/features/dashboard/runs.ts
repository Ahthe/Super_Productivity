export function runs(keys: string[], today: string, cadence: "day" | "week" | "month") {
  function period(iso: string) {
    const [year, month] = iso.split("-").map(Number);
    if (cadence === "month") return year * 12 + month;
    // Dates are already local keys. Treat them as UTC solely to count days across DST.
    const day = Date.parse(iso + "T00:00:00Z") / 86400000;
    // 1970-01-01 was Thursday, three days after Monday.
    return cadence === "week" ? Math.floor((day + 3) / 7) : day;
  }
  const periods = [...new Set(keys.filter((k) => k <= today).map(period))].sort((a, b) => a - b);
  let best = 0,
    run = 0,
    last = -Infinity;
  for (const p of periods) {
    run = p === last + 1 ? run + 1 : 1;
    best = Math.max(best, run);
    last = p;
  }
  return { current: last >= period(today) - 1 ? run : 0, best };
}
