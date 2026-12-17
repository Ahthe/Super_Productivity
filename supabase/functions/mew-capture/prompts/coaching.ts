import { momentum } from "./coaching/momentum.ts";
import { accountability } from "./coaching/accountability.ts";
import { daily } from "./coaching/daily.ts";
import { salah } from "./coaching/salah.ts";
import { wellbeing } from "./coaching/wellbeing.ts";

export const COACHING_PROMPT = [accountability, daily, salah, wellbeing, momentum].join("\n");
