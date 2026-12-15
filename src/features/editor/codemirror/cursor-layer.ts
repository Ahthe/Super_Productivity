import type { Extension } from "@codemirror/state";
import { EditorView, ViewPlugin, type ViewUpdate } from "@codemirror/view";
import type { CursorMotion } from "../../../utils/hooks/use-cursor-motion";
import { remoteSyncAnnotation } from "./use-markdown-editor";

type CaretMeasure =
  | { visible: false }
  | {
      visible: true;
      x: number;
      y: number;
      h: number;
      scrollTop: number;
      scrollLeft: number;
    };

type MoveKind = "typing" | "nav" | "pointer" | "passive";

const MAX_ANIMATED_JUMP_PX = 460;
const MAX_STREAK_LEN_PX = 180;
const RAPID_BURST_MS = 65;
const BLINK_IDLE_MS = 540;

/**
 * Evaluates a 1D cubic-bezier curve (approximating CSS cubic-bezier(p1x, p1y, p2x, p2y))
 * so interrupting a mid-flight animation starts cleanly from the actual on-screen visual pixel.
 */
function sampleCubicBezier(t: number, p1x: number, p1y: number, p2x: number, p2y: number): number {
  const clamped = Math.max(0, Math.min(1, t));
  if (clamped === 0 || clamped === 1) return clamped;
  // Newton-Raphson solve for parameter u where BezierX(u) = clamped
  let u = clamped;
  for (let i = 0; i < 4; i++) {
    const inv = 1 - u;
    const x = 3 * inv * inv * u * p1x + 3 * inv * u * u * p2x + u * u * u;
    const dx = 3 * inv * inv * p1x + 6 * inv * u * (p2x - p1x) + 3 * u * u * (1 - p2x);
    if (Math.abs(dx) < 1e-5) break;
    u = Math.max(0, Math.min(1, u - (x - clamped) / dx));
  }
  const inv = 1 - u;
  return 3 * inv * inv * u * p1y + 3 * inv * u * u * p2y + u * u * u;
}

/**
 * Transform-based CodeMirror 6 caret engine reproducing the Obsidian Ninja Cursor (0.0.14)
 * directional motion-streak physics alongside Smooth and Classic modes.
 *
 * - Classic: Immediate native-style movement.
 * - Smooth:  Gentle interpolation (62ms) without directional stretching.
 * - Ninja:   75ms cubic-bezier(0.34, 1.26, 0.84, 1) glide paired with an angled
 *            directional gradient streak (`atan2(dx, y1 - y2) + PI/2`) whose length
 *            and thickness scale with travel distance and movement angle.
 */
export function createCursorLayer(motion: CursorMotion): Extension {
  const plugin = ViewPlugin.fromClass(
    class {
      layerEl: HTMLDivElement;
      caretEl: HTMLDivElement;
      streakEl: HTMLDivElement;
      hasPos = false;
      curX = 0;
      curY = 0;
      lastScrollTop = 0;
      lastScrollLeft = 0;
      animFromX = 0;
      animFromY = 0;
      animToX = 0;
      animToY = 0;
      animStart = 0;
      animDuration = 0;
      animIsNinja = false;
      caretAnim: Animation | null = null;
      streakAnim: Animation | null = null;
      lastMoveAt = 0;
      blinkTimer: number | null = null;
      pendingMoveKind: MoveKind = "passive";
      suppressNextAnim = true;
      reducedMotionQuery: MediaQueryList | null;
      measureSpec: {
        read: (view: EditorView) => CaretMeasure;
        write: (measured: CaretMeasure, view: EditorView) => void;
      };

      private domComposing = false;
      private onCompositionStart: () => void;
      private onCompositionEnd: () => void;

      constructor(readonly view: EditorView) {
        this.reducedMotionQuery =
          typeof window !== "undefined" && typeof window.matchMedia === "function"
            ? window.matchMedia("(prefers-reduced-motion: reduce)")
            : null;

        const doc = view.dom.ownerDocument;
        this.layerEl = doc.createElement("div");
        this.layerEl.className = "sp-cursor-layer";
        this.layerEl.setAttribute("aria-hidden", "true");

        // Directional motion-streak tail (Obsidian Ninja Cursor 0.0.14 style)
        this.streakEl = doc.createElement("div");
        this.streakEl.className = "sp-cursor-streak";
        this.streakEl.style.visibility = "hidden";
        this.streakEl.style.opacity = "0";
        this.layerEl.appendChild(this.streakEl);

        // Primary caret head
        this.caretEl = doc.createElement("div");
        this.caretEl.className = "sp-cursor-caret";
        this.caretEl.dataset.motion = motion;
        this.caretEl.dataset.blink = "idle";
        this.caretEl.style.visibility = "hidden";
        this.layerEl.appendChild(this.caretEl);

        view.scrollDOM.appendChild(this.layerEl);

        this.measureSpec = {
          read: (v) => this.readCaret(v),
          write: (m, v) => this.writeCaret(m, v),
        };
        this.onCompositionStart = () => {
          this.domComposing = true;
          this.cancelAnims();
          this.caretEl.style.visibility = "hidden";
          this.view.dom.classList.remove("sp-custom-caret-active");
          this.hasPos = false;
        };
        this.onCompositionEnd = () => {
          this.domComposing = false;
          this.suppressNextAnim = true;
          this.pendingMoveKind = "passive";
          this.view.requestMeasure(this.measureSpec);
        };
        view.contentDOM.addEventListener("compositionstart", this.onCompositionStart);
        view.contentDOM.addEventListener("compositionend", this.onCompositionEnd);
        view.requestMeasure(this.measureSpec);
      }

      readCaret(view: EditorView): CaretMeasure {
        if (!view.hasFocus || view.composing || this.domComposing) return { visible: false };
        const { ranges, main } = view.state.selection;
        if (ranges.length !== 1 || !main.empty) return { visible: false };

        const coords = view.coordsAtPos(main.head, main.assoc || 1);
        if (!coords) return { visible: false };

        const scrollRect = view.scrollDOM.getBoundingClientRect();
        const scrollTop = view.scrollDOM.scrollTop;
        const scrollLeft = view.scrollDOM.scrollLeft;
        const x = coords.left - scrollRect.left + scrollLeft;
        const y = coords.top - scrollRect.top + scrollTop;
        const rawH = coords.bottom - coords.top;
        const h = rawH > 4 ? rawH : view.defaultLineHeight;

        return { visible: true, x, y, h, scrollTop, scrollLeft };
      }

      currentVisualPos(now: number): { x: number; y: number } {
        if (!this.caretAnim || this.animDuration <= 0) {
          return { x: this.curX, y: this.curY };
        }
        const elapsed = now - this.animStart;
        if (elapsed >= this.animDuration) {
          return { x: this.animToX, y: this.animToY };
        }
        const t = elapsed / this.animDuration;
        const eased = this.animIsNinja
          ? sampleCubicBezier(t, 0.34, 1.26, 0.84, 1)
          : sampleCubicBezier(t, 0.22, 1, 0.36, 1);
        return {
          x: this.animFromX + (this.animToX - this.animFromX) * eased,
          y: this.animFromY + (this.animToY - this.animFromY) * eased,
        };
      }

      scheduleBlink() {
        if (this.blinkTimer !== null) window.clearTimeout(this.blinkTimer);
        this.caretEl.dataset.blink = "moving";
        this.blinkTimer = window.setTimeout(() => {
          this.blinkTimer = null;
          this.caretEl.dataset.blink = "idle";
        }, BLINK_IDLE_MS);
      }

      cancelAnims() {
        if (this.caretAnim) {
          this.caretAnim.cancel();
          this.caretAnim = null;
        }
        if (this.streakAnim) {
          this.streakAnim.cancel();
          this.streakAnim = null;
        }
        this.streakEl.style.visibility = "hidden";
        this.streakEl.style.opacity = "0";
        this.animDuration = 0;
      }

      writeCaret(measured: CaretMeasure, view: EditorView) {
        const moveKind = this.pendingMoveKind;
        const suppressed = this.suppressNextAnim;
        this.pendingMoveKind = "passive";
        this.suppressNextAnim = false;

        if (!measured.visible) {
          this.cancelAnims();
          this.caretEl.style.visibility = "hidden";
          view.dom.classList.remove("sp-custom-caret-active");
          this.hasPos = false;
          return;
        }

        view.dom.classList.add("sp-custom-caret-active");
        const { x, y, h, scrollTop, scrollLeft } = measured;
        const now = performance.now();

        // If this measure was strictly a passive geometry/scroll notification while the
        // logical caret destination hasn't changed, do NOT kill an active typing animation!
        if (
          moveKind === "passive" &&
          this.hasPos &&
          this.caretAnim &&
          Math.abs(x - this.curX) < 0.75 &&
          Math.abs(y - this.curY) < 0.75
        ) {
          this.lastScrollTop = scrollTop;
          this.lastScrollLeft = scrollLeft;
          return;
        }

        const prevVisual = this.hasPos ? this.currentVisualPos(now) : { x, y };
        const dx = x - prevVisual.x;
        const dy = y - prevVisual.y;
        const dist = Math.hypot(dx, dy);

        const prefersReduced = this.reducedMotionQuery?.matches ?? false;
        const effectiveMotion: CursorMotion = prefersReduced ? "classic" : motion;
        this.caretEl.dataset.motion = effectiveMotion;

        this.caretEl.style.visibility = "visible";
        this.caretEl.style.height = `${h.toFixed(1)}px`;

        const scrolled =
          this.hasPos &&
          (Math.abs(scrollTop - this.lastScrollTop) > 1 || Math.abs(scrollLeft - this.lastScrollLeft) > 1);
        const isTooFar = dist > MAX_ANIMATED_JUMP_PX;

        const canAnimate =
          effectiveMotion !== "classic" &&
          this.hasPos &&
          !suppressed &&
          moveKind !== "passive" &&
          !(moveKind === "pointer" && scrolled) &&
          dist >= 1 &&
          !isTooFar &&
          typeof this.caretEl.animate === "function";

        this.cancelAnims();
        this.caretEl.style.transform = `translate3d(${x.toFixed(2)}px, ${y.toFixed(2)}px, 0)`;

        if (canAnimate) {
          const isBurst = now - this.lastMoveAt < RAPID_BURST_MS;
          if (effectiveMotion === "smooth") {
            const duration = moveKind === "nav" || moveKind === "pointer" ? 68 : isBurst ? 42 : 58;
            this.animFromX = prevVisual.x;
            this.animFromY = prevVisual.y;
            this.animToX = x;
            this.animToY = y;
            this.animStart = now;
            this.animDuration = duration;
            this.animIsNinja = false;
            this.caretAnim = this.caretEl.animate(
              [
                { transform: `translate3d(${prevVisual.x.toFixed(2)}px, ${prevVisual.y.toFixed(2)}px, 0)` },
                { transform: `translate3d(${x.toFixed(2)}px, ${y.toFixed(2)}px, 0)` },
              ],
              {
                duration,
                easing: "cubic-bezier(0.22, 1, 0.36, 1)",
              },
            );
          } else {
            // Authentic Obsidian Ninja Cursor (0.0.14) directional motion physics:
            // 75ms cubic-bezier(0.34, 1.26, 0.84, 1) caret glide + angled fading directional streak.
            const duration = isBurst ? 58 : 75;
            const dyCartesian = prevVisual.y - y;
            const dragAngle = Math.atan2(dx, dyCartesian) + Math.PI / 2;
            const streakWidth = Math.min(dist, MAX_STREAK_LEN_PX);
            const streakHeight =
              Math.abs(Math.sin(dragAngle)) * 6 + Math.abs(Math.cos(dragAngle)) * h;
            const yOffset = (h - streakHeight) / 2;
            const startY = prevVisual.y + yOffset;
            const endY = y + yOffset;
            const angleDeg = (dragAngle * 180) / Math.PI;

            // Directional stretch on the gliding caret head + crisp settle
            const horiz = Math.abs(dy) < h * 0.55;
            const stretchScaleX = horiz ? Math.min(2.6, 1 + Math.min(dist, 96) / 36) : 0.94;
            const stretchScaleY = horiz ? 0.96 : Math.min(1.42, 1 + Math.min(dist, 120) / 140);
            const midX = prevVisual.x + dx * 0.55;
            const midY = prevVisual.y + dy * 0.55;

            this.animFromX = prevVisual.x;
            this.animFromY = prevVisual.y;
            this.animToX = x;
            this.animToY = y;
            this.animStart = now;
            this.animDuration = duration;
            this.animIsNinja = true;

            this.caretAnim = this.caretEl.animate(
              [
                {
                  transform: `translate3d(${prevVisual.x.toFixed(2)}px, ${prevVisual.y.toFixed(2)}px, 0) scaleX(1) scaleY(1)`,
                },
                {
                  transform: `translate3d(${midX.toFixed(2)}px, ${midY.toFixed(2)}px, 0) scaleX(${stretchScaleX.toFixed(2)}) scaleY(${stretchScaleY.toFixed(2)})`,
                  offset: 0.35,
                },
                {
                  transform: `translate3d(${x.toFixed(2)}px, ${y.toFixed(2)}px, 0) scaleX(1) scaleY(1)`,
                },
              ],
              {
                duration,
                easing: "cubic-bezier(0.34, 1.26, 0.84, 1)",
              },
            );

            // Render the trailing directional slash/streak (matches Obsidian `.x-cursor:after`),
            // staying strictly between (prevVisual -> target) without overshooting behind prevVisual.
            const streakStartX = prevVisual.x + dx * 0.45;
            const streakStartY = startY + (endY - startY) * 0.45;
            this.streakEl.style.visibility = "visible";
            this.streakEl.style.width = `${Math.max(4, streakWidth).toFixed(1)}px`;
            this.streakEl.style.height = `${Math.max(3, streakHeight).toFixed(1)}px`;
            this.streakEl.style.transform = `translate3d(${x.toFixed(2)}px, ${endY.toFixed(2)}px, 0) rotate(${angleDeg.toFixed(2)}deg)`;

            this.streakAnim = this.streakEl.animate(
              [
                {
                  transform: `translate3d(${streakStartX.toFixed(2)}px, ${streakStartY.toFixed(2)}px, 0) rotate(${angleDeg.toFixed(2)}deg) scaleX(0.75)`,
                  opacity: 0.64,
                },
                {
                  transform: `translate3d(${(prevVisual.x + dx * 0.85).toFixed(2)}px, ${(startY + (endY - startY) * 0.85).toFixed(2)}px, 0) rotate(${angleDeg.toFixed(2)}deg) scaleX(0.95)`,
                  opacity: 0.46,
                  offset: 0.48,
                },
                {
                  transform: `translate3d(${x.toFixed(2)}px, ${endY.toFixed(2)}px, 0) rotate(${angleDeg.toFixed(2)}deg) scaleX(0.08)`,
                  opacity: 0,
                },
              ],
              {
                duration,
                easing: "cubic-bezier(0.34, 1.26, 0.84, 1)",
              },
            );

            const activeStreak = this.streakAnim;
            activeStreak.onfinish = () => {
              if (this.streakAnim === activeStreak) {
                this.streakAnim = null;
                this.streakEl.style.visibility = "hidden";
                this.streakEl.style.opacity = "0";
              }
            };
          }

          if (this.caretAnim) {
            const active = this.caretAnim;
            active.onfinish = () => {
              if (this.caretAnim === active) {
                this.caretAnim = null;
                this.animDuration = 0;
              }
            };
          }
        }

        if (dist >= 0.75 || !this.hasPos) {
          this.scheduleBlink();
          this.lastMoveAt = now;
        }
        this.curX = x;
        this.curY = y;
        this.lastScrollTop = scrollTop;
        this.lastScrollLeft = scrollLeft;
        this.hasPos = true;
      }

      update(update: ViewUpdate) {
        const isRemoteSync =
          update.transactions.length > 0 &&
          update.transactions.every((tr) => tr.annotation(remoteSyncAnnotation) === true);
        if (isRemoteSync) {
          // Remote sync updates re-anchor quietly without triggering a stray Ninja slash
          this.suppressNextAnim = true;
          this.pendingMoveKind = "passive";
          update.view.requestMeasure(this.measureSpec);
          return;
        }

        const activeMove = update.docChanged || update.selectionSet;
        const passiveShift = update.focusChanged || update.geometryChanged || update.viewportChanged;
        if (!activeMove && !passiveShift) return;

        const isPointerSelect = update.transactions.some((tr) => tr.isUserEvent("select.pointer"));
        const isPasteOrUndo = update.transactions.some(
          (tr) => tr.isUserEvent("input.paste") || tr.isUserEvent("undo") || tr.isUserEvent("redo"),
        );

        if (activeMove) {
          if (update.focusChanged || isPasteOrUndo) {
            this.suppressNextAnim = true;
            this.pendingMoveKind = "passive";
          } else if (update.docChanged) {
            this.suppressNextAnim = false;
            this.pendingMoveKind = "typing";
          } else if (isPointerSelect) {
            this.suppressNextAnim = false;
            this.pendingMoveKind = "pointer";
          } else {
            this.suppressNextAnim = false;
            this.pendingMoveKind = "nav";
          }
        } else if (passiveShift) {
          // CRITICAL FIX (6.6G): NEVER let a follow-up geometryChanged / viewportChanged
          // event overwrite a pending active typing/nav animation in the same frame!
          if (this.pendingMoveKind === "passive") {
            if (update.focusChanged) {
              this.suppressNextAnim = true;
            }
          }
        }

        update.view.requestMeasure(this.measureSpec);
      }

      destroy() {
        this.cancelAnims();
        if (this.blinkTimer !== null) {
          window.clearTimeout(this.blinkTimer);
          this.blinkTimer = null;
        }
        this.view.contentDOM.removeEventListener("compositionstart", this.onCompositionStart);
        this.view.contentDOM.removeEventListener("compositionend", this.onCompositionEnd);
        this.view.dom.classList.remove("sp-custom-caret-active");
        this.layerEl.remove();
      }
    },
  );

  return plugin;
}

export const customCursorLayer: Extension = createCursorLayer("ninja");
