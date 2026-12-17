export type WorkoutLog = {
  id: string;
  date: string; // YYYY-MM-DD
  exercise: string;
  weightLbs: number;
  sets: number;
  reps: number;
  notes?: string;
  createdAt: number;
};

export type CalorieLog = {
  id: string;
  date: string; // YYYY-MM-DD
  calories: number;
  proteinG?: number;
  label?: string;
  createdAt: number;
};

export type BodyWeightLog = {
  id: string;
  date: string; // YYYY-MM-DD
  weightLbs: number;
  createdAt: number;
};

export type FitnessTrashItem =
  | { kind: "workout"; deletedAt: number; item: WorkoutLog }
  | { kind: "calories"; deletedAt: number; item: CalorieLog }
  | { kind: "bodyweight"; deletedAt: number; item: BodyWeightLog };

export type FitnessData = {
  calorieTarget: number;
  bodyWeightGoalLbs: number | null;
  targetsUpdatedAt?: number;
  workouts: WorkoutLog[];
  calories: CalorieLog[];
  bodyWeights: BodyWeightLog[];
  /** Tombstones (entryId -> deletedAtMs) prevent stale devices from resurrecting deleted entries. */
  deletedIds?: Record<string, number>;
  /** Soft-deleted entries kept briefly for 1-tap deletion recovery across devices. */
  trashed?: FitnessTrashItem[];
};

export const SUPERLOG_PALETTE = [
  "#5567e6", // Cobalt
  "#5ec488", // Emerald
  "#dfb061", // Amber
  "#e2646b", // Coral Rose
  "#b585f6", // Violet
  "#f8d465", // Gold
] as const;

export const DEFAULT_FITNESS_DATA: FitnessData = {
  calorieTarget: 2000,
  bodyWeightGoalLbs: null,
  workouts: [],
  calories: [],
  bodyWeights: [],
};

export type SuperlogSegment = {
  key: string;
  label: string;
  color: string;
  value: number; // Normalized stack height contribution
  displayValue: string;
  kind: "lift" | "calories";
};

export type SuperlogDayBucket = {
  date: string;
  shortLabel: string;
  totalCalories: number;
  totalVolumeLbs: number;
  topLiftLbs: number | null;
  topLiftExercise: string | null;
  bodyWeightLbs: number | null;
  workouts: WorkoutLog[];
  calorieEntries: CalorieLog[];
  segments: SuperlogSegment[];
  stackTotal: number;
};

export type LiftProgressionSummary = {
  exercise: string;
  color: string;
  latestLbs: number;
  bestLbs: number;
  firstLbs: number;
  deltaLbs: number;
  sessions: number;
  lastDate: string;
};

export type FitnessAnalytics = {
  today: string;
  todayCalories: number;
  calorieTarget: number;
  avg7dCalories: number;
  workoutsThisWeek: number;
  totalVolumeThisWeekLbs: number;
  latestBodyWeightLbs: number | null;
  bodyWeightDeltaLbs: number | null;
  lifts: LiftProgressionSummary[];
  buckets: SuperlogDayBucket[];
  legend: Array<{ key: string; label: string; color: string }>;
};
