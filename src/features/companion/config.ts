export type CompanionMode = "idle" | "tracking" | "curious" | "attentive" | "bored" | "drowsy";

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
  [-0.55, -0.45],
  [-0.2, -0.55],
  [0.15, -0.4],
  [-0.7, -0.1],
  [0, 0],
];

export const TICK_MS = 140;
export const R_NEAR = 130;
export const R_FAR = 420;
export const R_TRACK_SAT = 110;
export const LID_STAGGER_MS = 18;
export const SACCADE_MS = 120;

export const TYPING_CALM_MS = 4500;
export const TASK_REACTION_COOLDOWN_MS = 4500;
export const BORED_AFTER_MS = 35_000;
export const DROWSY_AFTER_MS = 65_000;

export const POLICY: Record<CompanionMode, PosePolicy> = {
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
    earY: 27,
    earSpread: -2,
    lidRy: 14.8,
    lidCy: 0,
    eyeRx: 8.2,
    flatTop: 0,
    slant: 0.06,
    gain: 0.9,
  },
  curious: {
    earY: 26,
    earSpread: -2,
    lidRy: 15.5,
    lidCy: 0,
    eyeRx: 8.8,
    flatTop: 0,
    slant: 0,
    gain: 0.85,
  },
  attentive: {
    earY: 30,
    earSpread: -1,
    lidRy: 13.8,
    lidCy: 0,
    eyeRx: 7.8,
    flatTop: 0,
    slant: 0,
    gain: 0,
  },
  bored: {
    earY: 44,
    earSpread: 5,
    lidRy: 10,
    lidCy: 3,
    eyeRx: 7.8,
    flatTop: 0.45,
    slant: 0,
    gain: 0,
  },
  drowsy: {
    earY: 51,
    earSpread: 10,
    lidRy: 6.5,
    lidCy: 7.5,
    eyeRx: 7.8,
    flatTop: 0.72,
    slant: 0,
    gain: 0,
  },
};
