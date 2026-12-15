import {
  BORED_AFTER_MS,
  DROWSY_AFTER_MS,
  IDLE_LOOK_TARGETS,
  LID_STAGGER_MS,
  POLICY,
  R_FAR,
  R_NEAR,
  SACCADE_MS,
  TASK_REACTION_COOLDOWN_MS,
  TICK_MS,
  TYPING_CALM_MS,
  type CompanionMode,
  type Side,
} from "./config";
import { gazeFromClientPoint, rand } from "./geometry";
import { createGestureScheduler, type BatCatRig } from "./rig";

export function startCompanionMind(
  el: SVGSVGElement,
  rig: BatCatRig,
  onModeChange: (mode: CompanionMode) => void,
): () => void {
  const scheduler = createGestureScheduler();
  const isCoarsePointer = typeof window !== "undefined" && Boolean(window.matchMedia?.("(pointer: coarse)").matches);

  let mode: CompanionMode = "idle";
  let rect: DOMRect | null = null;
  let pointerPresent = false;
  let lastPointerX = 0;
  let lastPointerY = 0;
  let lastActiveAt = Date.now();
  let lastTypedAt = 0;
  let lastTaskReactionAt = 0;
  let nextBlinkAt = Date.now() + rand(2400, 5600);
  let nextLookAt = Date.now() + rand(6500, 14000);
  let lookIndex = -1;
  let onScreen = true;
  let tabVisible = document.visibilityState === "visible";
  let timer: number | null = null;

  const setMode = (next: CompanionMode) => {
    if (mode === next) return;
    mode = next;
    onModeChange(next);
    const p = POLICY[next];
    scheduler.run("pose", (ctx) => {
      const ease: [number, number, number, number] = [0.22, 1, 0.36, 1];
      ctx.anim(rig.earLY, p.earY, { duration: 0.36, ease });
      ctx.anim(rig.earRY, p.earY, { duration: 0.36, ease });
      ctx.anim(rig.earSpreadL, p.earSpread, { duration: 0.36, ease });
      ctx.anim(rig.earSpreadR, p.earSpread, { duration: 0.36, ease });
      ctx.anim(rig.poseLidRy, p.lidRy, { duration: 0.36, ease });
      ctx.anim(rig.lidCy, p.lidCy, { duration: 0.36, ease });
      ctx.anim(rig.eyeRx, p.eyeRx, { duration: 0.36, ease });
      ctx.anim(rig.flatTop, p.flatTop, { duration: 0.36, ease });
      ctx.anim(rig.slant, p.slant, { duration: 0.36, ease });
    });
  };

  const blink = (slow = false) => {
    scheduler.run("blink", (ctx) => {
      const closeDur = slow ? 0.3 : 0.07;
      const openDur = slow ? 0.38 : 0.14;
      const holdMs = slow ? 180 : 40;
      const closeEase: [number, number, number, number] = [0.4, 0, 1, 1];
      const openEase: [number, number, number, number] = [0.2, 1.15, 0.45, 1];
      ctx.busyFor((closeDur + openDur) * 1000 + holdMs + LID_STAGGER_MS);
      ctx.anim(rig.lidOpenL, slow ? 0.15 : 0, { duration: closeDur, ease: closeEase });
      ctx.after(LID_STAGGER_MS, () => {
        ctx.anim(rig.lidOpenR, slow ? 0.15 : 0, { duration: closeDur, ease: closeEase });
      });
      ctx.after(closeDur * 1000 + holdMs, () => {
        ctx.anim(rig.lidOpenL, 1, { duration: openDur, ease: openEase });
        ctx.after(LID_STAGGER_MS, () => {
          ctx.anim(rig.lidOpenR, 1, { duration: openDur, ease: openEase });
        });
      });
    });
  };

  const earFlick = (preferred?: Side) => {
    const side: Side = preferred ?? (Math.random() < 0.5 ? "left" : "right");
    const mv = side === "left" ? rig.earFlickOffsetL : rig.earFlickOffsetR;
    scheduler.run("ear", (ctx) => {
      ctx.busyFor(240);
      ctx.anim(mv, -7, { duration: 0.06, ease: [0, 0, 0.2, 1] });
      ctx.after(65, () => {
        ctx.anim(mv, 0, { duration: 0.16, ease: [0.34, 1.25, 0.64, 1] });
      });
    });
  };

  const measure = () => {
    rect = el.getBoundingClientRect();
  };

  // Throttled pointer tracking: active ONLY on desktop fine pointers and ONLY while visible & nearby
  let moveScheduled = false;
  let queuedX = 0;
  let queuedY = 0;

  const onPointerMove = (e: PointerEvent) => {
    if (isCoarsePointer || e.pointerType !== "mouse") return;
    queuedX = e.clientX;
    queuedY = e.clientY;
    if (moveScheduled) return;
    moveScheduled = true;
    requestAnimationFrame(() => {
      moveScheduled = false;
      if (!tabVisible || !onScreen || !rect) return;
      const now = Date.now();
      lastPointerX = queuedX;
      lastPointerY = queuedY;
      pointerPresent = true;

      // Stay quiet and attentive while actively typing
      if (now - lastTypedAt < TYPING_CALM_MS) return;

      const { gx, gy, dist } = gazeFromClientPoint(lastPointerX, lastPointerY, rect, POLICY[mode].gain);
      if (dist <= R_FAR) {
        lastActiveAt = now;
        if (dist <= R_NEAR) setMode("curious");
        else setMode("tracking");
        if (!scheduler.isBusy("gaze")) {
          rig.gazeX.set(gx);
          rig.gazeY.set(gy);
        }
      } else if (mode === "tracking" || mode === "curious") {
        setMode("idle");
      }
    });
  };

  const onPointerLeave = (e: PointerEvent) => {
    if (e.relatedTarget === null) {
      pointerPresent = false;
    }
  };

  // Zero-cost typing detection: never triggers movement per keypress — holds calm attentive pose
  const onEditorInput = (e: Event) => {
    const target = e.target as HTMLElement | null;
    if (!target?.closest?.(".cm-content")) return;
    const now = Date.now();
    lastTypedAt = now;
    lastActiveAt = now;
    if (mode !== "attentive") {
      setMode("attentive");
      rig.gazeX.set(-0.28);
      rig.gazeY.set(-0.32);
    }
  };

  // Subtle acknowledgment when completing a task (occasional blink or ear flick, never noisy)
  const onTaskCompleted = () => {
    if (!tabVisible || !onScreen) return;
    const now = Date.now();
    if (now - lastTaskReactionAt < TASK_REACTION_COOLDOWN_MS) return;
    lastTaskReactionAt = now;
    lastActiveAt = now;
    if (Math.random() < 0.5) blink(false);
    else earFlick();
  };

  const tick = () => {
    if (!tabVisible || !onScreen) return;
    const now = Date.now();
    const isTyping = now - lastTypedAt < TYPING_CALM_MS;

    if (isTyping) {
      if (mode !== "attentive") setMode("attentive");
      // Only very infrequent calm blinks during typing — zero jitter
      if (now > nextBlinkAt) {
        blink(false);
        nextBlinkAt = now + rand(4800, 8200);
      }
      return;
    }

    if (mode === "attentive") {
      setMode("idle");
    }

    const idleMs = now - lastActiveAt;
    if (!pointerPresent || isCoarsePointer) {
      if (idleMs > DROWSY_AFTER_MS) setMode("drowsy");
      else if (idleMs > BORED_AFTER_MS) setMode("bored");
      else if (mode === "bored" || mode === "drowsy") setMode("idle");
    }

    if (now > nextBlinkAt && !scheduler.isBusy("blink")) {
      blink(mode === "drowsy");
      const interval = mode === "drowsy" || mode === "bored" ? rand(6200, 10500) : rand(3000, 6800);
      nextBlinkAt = now + interval;
    }

    // Subtle idle eye glances when pointer is not nearby (or on mobile)
    if (now > nextLookAt && (mode === "idle" || mode === "bored") && !scheduler.isBusy("gaze")) {
      let nextIdx = Math.floor(Math.random() * IDLE_LOOK_TARGETS.length);
      if (nextIdx === lookIndex) nextIdx = (nextIdx + 1) % IDLE_LOOK_TARGETS.length;
      lookIndex = nextIdx;
      const [tx, ty] = IDLE_LOOK_TARGETS[nextIdx];
      scheduler.run("gaze", (ctx) => {
        const ease: [number, number, number, number] = [0.22, 1, 0.36, 1];
        ctx.anim(rig.gazeX, tx, { duration: SACCADE_MS / 1000, ease });
        ctx.anim(rig.gazeY, ty, { duration: SACCADE_MS / 1000, ease });
      });
      nextLookAt = now + rand(7500, 15000);
    }
  };

  const suspend = () => {
    if (timer !== null) {
      window.clearInterval(timer);
      timer = null;
    }
    scheduler.cancelAll();
    pointerPresent = false;
    if (!isCoarsePointer) {
      window.removeEventListener("pointermove", onPointerMove);
    }
  };

  const resume = () => {
    if (timer !== null) return;
    measure();
    if (!isCoarsePointer) {
      window.addEventListener("pointermove", onPointerMove, { passive: true });
    }
    timer = window.setInterval(tick, TICK_MS);
  };

  const sync = () => {
    if (tabVisible && onScreen) resume();
    else suspend();
  };

  const onVisibility = () => {
    tabVisible = document.visibilityState === "visible";
    sync();
  };

  const io = new IntersectionObserver(
    ([entry]) => {
      onScreen = entry.isIntersecting;
      sync();
    },
    { rootMargin: "40px" },
  );
  io.observe(el);

  window.addEventListener("resize", measure, { passive: true });
  window.addEventListener("pointerout", onPointerLeave, { passive: true });
  document.addEventListener("visibilitychange", onVisibility);
  document.addEventListener("input", onEditorInput, { passive: true });
  window.addEventListener("sp-task-completed", onTaskCompleted);

  sync();

  return () => {
    suspend();
    io.disconnect();
    window.removeEventListener("resize", measure);
    window.removeEventListener("pointerout", onPointerLeave);
    document.removeEventListener("visibilitychange", onVisibility);
    document.removeEventListener("input", onEditorInput);
    window.removeEventListener("sp-task-completed", onTaskCompleted);
  };
}
