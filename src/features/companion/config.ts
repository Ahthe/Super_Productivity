export type CompanionMode = "listening"|"thinking"|"delighted"| "idle" | "tracking" | "curious" | "attentive" | "focused" | "bored" | "drowsy";

export type Side = "left" | "right";

export interface PosePolicy {
  earY: number;
  earSpread: number;
  lidRy: number;
  lidCy: number;
  eyeRx: number;
  flatTop: number;
  slant: number;
  gain: number;
}

export const HEAD = { x: 90, y: 110 };
export const HEAD_RX = 39;
export const HEAD_RY = 40;
export const EYE_L_X = 77.5;
export const EYE_R_X = 102.5;
export const EYE_Y = 112;
export const EAR_L_X = 62;
export const EAR_R_X = 118;
export const EAR_Y = 32;

export const EYE_TRAVEL = 18;
export const HEAD_TRAVEL = 6;
export const EAR_LAG_TRAVEL = 3;

export const IDLE_LOOK_TARGETS: Array<[number, number]> = [
  [-0.65, -0.45],
  [-0.25, -0.6],
  [0.25, -0.42],
  [-0.75, -0.05],
  [0.45, -0.15],
  [0, 0],
];

export const TICK_MS = 140;
export const R_NEAR = 130;
export const R_FAR = 420;
export const R_TRACK_SAT = 110;
export const LID_STAGGER_MS = 18;
export const SACCADE_MS = 130;

export const TYPING_CALM_MS = 4200;
export const TOUCH_GLANCE_MS = 2400;
export const TASK_REACTION_COOLDOWN_MS = 3200;
export const BORED_AFTER_MS = 24_000;
export const DROWSY_AFTER_MS = 48_000;

export const POLICY: Record<CompanionMode, PosePolicy> = {
  listening: {earY:15,earSpread:4,lidRy:16,lidCy:-3,eyeRx:8,flatTop:0,slant:0,gain:0.7},
  thinking: {earY:27,earSpread:-3,lidRy:11,lidCy:-4,eyeRx:7,flatTop:0.18,slant:0,gain:0.6},
  delighted: {earY:19,earSpread:6,lidRy:6,lidCy:-2,eyeRx:9,flatTop:0,slant:0,gain:0.6},
  idle: {
    earY: 32,
    earSpread: 0,
    lidRy: 14,
    lidCy: 0,
    eyeRx: 7.8,
    flatTop: 0,
    slant: 0,
    gain: 0.6,
  },
  tracking: {
    earY: 26,
    earSpread: -2.5,
    lidRy: 15,
    lidCy: 0,
    eyeRx: 8.3,
    flatTop: 0,
    slant: 0.08,
    gain: 0.9,
  },
  curious: {
    earY: 22,
    earSpread: -3.5,
    lidRy: 16.4,
    lidCy: -0.8,
    eyeRx: 9.1,
    flatTop: 0,
    slant: 0.04,
    gain: 0.85,
  },
  attentive: {
    earY: 25,
    earSpread: -2,
    lidRy: 14.8,
    lidCy: -0.5,
    eyeRx: 8.2,
    flatTop: 0,
    slant: 0,
    gain: 0,
  },
  focused: {
    earY: 42,
    earSpread: 4,
    lidRy: 8.6,
    lidCy: 4.5,
    eyeRx: 7.8,
    flatTop: 0.56,
    slant: 0,
    gain: 0,
  },
  bored: {
    earY: 44,
    earSpread: 5.5,
    lidRy: 9.5,
    lidCy: 3.5,
    eyeRx: 7.8,
    flatTop: 0.48,
    slant: 0,
    gain: 0,
  },
  drowsy: {
    earY: 52,
    earSpread: 10.5,
    lidRy: 6.2,
    lidCy: 7.8,
    eyeRx: 7.8,
    flatTop: 0.74,
    slant: 0,
    gain: 0,
  },
};
