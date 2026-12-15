import { useMemo } from "react";
import { animate, useMotionValue, useSpring, useTransform, type MotionValue } from "motion/react";
import {
  EAR_LAG_TRAVEL,
  EAR_L_X,
  EAR_R_X,
  EAR_Y,
  EYE_L_X,
  EYE_R_X,
  EYE_TRAVEL,
  EYE_Y,
  HEAD,
  HEAD_TRAVEL,
  POLICY,
} from "./config";
import { earPath, eyePath } from "./geometry";

export type Channel = "blink" | "ear" | "gaze" | "pose";

export type AnimControl = ReturnType<typeof animate>;

export interface ChannelContext {
  isAlive: () => boolean;
  anim: (
    mv: MotionValue<number>,
    to: number,
    options?: { duration?: number; ease?: [number, number, number, number] },
  ) => AnimControl | null;
  after: (ms: number, cb: () => void) => void;
  busyFor: (ms: number) => void;
}

export interface GestureScheduler {
  run: (channel: Channel, fn: (ctx: ChannelContext) => void) => void;
  cancel: (channel: Channel) => void;
  cancelAll: () => void;
  isBusy: (...channels: Channel[]) => boolean;
}

const ALL_CHANNELS: Channel[] = ["blink", "ear", "gaze", "pose"];

export function createGestureScheduler(): GestureScheduler {
  const buckets: Record<
    Channel,
    { gen: number; timers: number[]; controls: AnimControl[]; busyUntil: number }
  > = {
    blink: { gen: 0, timers: [], controls: [], busyUntil: 0 },
    ear: { gen: 0, timers: [], controls: [], busyUntil: 0 },
    gaze: { gen: 0, timers: [], controls: [], busyUntil: 0 },
    pose: { gen: 0, timers: [], controls: [], busyUntil: 0 },
  };

  const cancel = (channel: Channel) => {
    const b = buckets[channel];
    b.gen += 1;
    b.busyUntil = 0;
    for (const t of b.timers) window.clearTimeout(t);
    for (const c of b.controls) c.stop();
    b.timers = [];
    b.controls = [];
  };

  const cancelAll = () => {
    for (const ch of ALL_CHANNELS) cancel(ch);
  };

  const isBusy = (...channels: Channel[]) => {
    const now = Date.now();
    return channels.some((ch) => buckets[ch].busyUntil > now);
  };

  const run = (channel: Channel, fn: (ctx: ChannelContext) => void) => {
    cancel(channel);
    const b = buckets[channel];
    const myGen = b.gen;

    const ctx: ChannelContext = {
      isAlive: () => b.gen === myGen,
      anim: (mv, to, options) => {
        if (b.gen !== myGen) return null;
        const ctrl = animate(mv, to, options);
        b.controls.push(ctrl);
        return ctrl;
      },
      after: (ms, cb) => {
        if (b.gen !== myGen) return;
        const id = window.setTimeout(() => {
          if (b.gen !== myGen) return;
          cb();
        }, ms);
        b.timers.push(id);
      },
      busyFor: (ms) => {
        if (b.gen !== myGen) return;
        const until = Date.now() + ms;
        if (until > b.busyUntil) b.busyUntil = until;
      },
    };

    fn(ctx);
  };

  return { run, cancel, cancelAll, isBusy };
}

export interface BatCatRig {
  gazeX: MotionValue<number>;
  gazeY: MotionValue<number>;
  poseLidRy: MotionValue<number>;
  lidOpenL: MotionValue<number>;
  lidOpenR: MotionValue<number>;
  lidCy: MotionValue<number>;
  eyeRx: MotionValue<number>;
  flatTop: MotionValue<number>;
  slant: MotionValue<number>;
  earLY: MotionValue<number>;
  earRY: MotionValue<number>;
  earFlickOffsetL: MotionValue<number>;
  earFlickOffsetR: MotionValue<number>;
  earSpreadL: MotionValue<number>;
  earSpreadR: MotionValue<number>;
  headCx: MotionValue<number>;
  headCy: MotionValue<number>;
  earLD: MotionValue<string>;
  earRD: MotionValue<string>;
  eyeLD: MotionValue<string>;
  eyeRD: MotionValue<string>;
}

const EYE_SPRING = { stiffness: 420, damping: 32, mass: 0.45 };
const HEAD_SPRING = { stiffness: 100, damping: 22, mass: 0.9 };
const EAR_SPRING = { stiffness: 90, damping: 20, mass: 1 };
const POSE_SPRING = { stiffness: 220, damping: 26, mass: 0.65 };

export function useBatCatRig(): BatCatRig {
  const gazeX = useMotionValue(0);
  const gazeY = useMotionValue(0);
  const poseLidRy = useMotionValue(POLICY.idle.lidRy);
  const lidOpenL = useMotionValue(1);
  const lidOpenR = useMotionValue(1);
  const lidCy = useMotionValue(0);
  const eyeRx = useMotionValue(POLICY.idle.eyeRx);
  const flatTop = useMotionValue(0);
  const slant = useMotionValue(0);

  const earLY = useMotionValue(EAR_Y);
  const earRY = useMotionValue(EAR_Y);
  const earFlickOffsetL = useMotionValue(0);
  const earFlickOffsetR = useMotionValue(0);
  const earSpreadL = useMotionValue(0);
  const earSpreadR = useMotionValue(0);

  const headFollowX = useSpring(gazeX, HEAD_SPRING);
  const headFollowY = useSpring(gazeY, HEAD_SPRING);
  const earFollowX = useSpring(gazeX, EAR_SPRING);
  const eyeGazeX = useSpring(gazeX, EYE_SPRING);
  const eyeGazeY = useSpring(gazeY, EYE_SPRING);

  const smoothEarLY = useSpring(earLY, POSE_SPRING);
  const smoothEarRY = useSpring(earRY, POSE_SPRING);
  const smoothEarSpreadL = useSpring(earSpreadL, POSE_SPRING);
  const smoothEarSpreadR = useSpring(earSpreadR, POSE_SPRING);
  const smoothPoseLidRy = useSpring(poseLidRy, POSE_SPRING);
  const smoothLidCy = useSpring(lidCy, POSE_SPRING);
  const smoothFlatTop = useSpring(flatTop, POSE_SPRING);

  const headCx = useTransform(headFollowX, (v) => HEAD.x + v * HEAD_TRAVEL);
  const headCy = useTransform(headFollowY, (v) => HEAD.y + v * HEAD_TRAVEL);

  const earLD = useTransform(
    [smoothEarLY, earFlickOffsetL, smoothEarSpreadL, earFollowX] as MotionValue<number>[],
    ([y, flickY, spread, follow]: number[]) => earPath(EAR_L_X - spread - follow * EAR_LAG_TRAVEL, y + flickY, "left"),
  );
  const earRD = useTransform(
    [smoothEarRY, earFlickOffsetR, smoothEarSpreadR, earFollowX] as MotionValue<number>[],
    ([y, flickY, spread, follow]: number[]) => earPath(EAR_R_X + spread - follow * EAR_LAG_TRAVEL, y + flickY, "right"),
  );

  const eyeLD = useTransform(
    [eyeGazeX, eyeGazeY, smoothLidCy, eyeRx, smoothPoseLidRy, lidOpenL, smoothFlatTop, slant] as MotionValue<number>[],
    ([gx, gy, lcy, rx, ry, open, ft, sl]: number[]) =>
      eyePath({
        cx: EYE_L_X + gx * EYE_TRAVEL,
        cy: EYE_Y + gy * EYE_TRAVEL + lcy,
        rx,
        ry: ry * open,
        flatTop: ft,
        slant: sl,
        side: "left",
      }),
  );

  const eyeRD = useTransform(
    [eyeGazeX, eyeGazeY, smoothLidCy, eyeRx, smoothPoseLidRy, lidOpenR, smoothFlatTop, slant] as MotionValue<number>[],
    ([gx, gy, lcy, rx, ry, open, ft, sl]: number[]) =>
      eyePath({
        cx: EYE_R_X + gx * EYE_TRAVEL,
        cy: EYE_Y + gy * EYE_TRAVEL + lcy,
        rx,
        ry: ry * open,
        flatTop: ft,
        slant: sl,
        side: "right",
      }),
  );

  return useMemo(
    () => ({
      gazeX,
      gazeY,
      poseLidRy,
      lidOpenL,
      lidOpenR,
      lidCy,
      eyeRx,
      flatTop,
      slant,
      earLY,
      earRY,
      earFlickOffsetL,
      earFlickOffsetR,
      earSpreadL,
      earSpreadR,
      headCx,
      headCy,
      earLD,
      earRD,
      eyeLD,
      eyeRD,
    }),
    [
      gazeX,
      gazeY,
      poseLidRy,
      lidOpenL,
      lidOpenR,
      lidCy,
      eyeRx,
      flatTop,
      slant,
      earLY,
      earRY,
      earFlickOffsetL,
      earFlickOffsetR,
      earSpreadL,
      earSpreadR,
      headCx,
      headCy,
      earLD,
      earRD,
      eyeLD,
      eyeRD,
    ],
  );
}
