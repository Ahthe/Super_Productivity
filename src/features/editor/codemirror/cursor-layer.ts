import type { Extension } from "@codemirror/state";
import { type EditorView, ViewPlugin, type ViewUpdate } from "@codemirror/view";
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

const BLINK_IDLE_MS = 520;
const RAPID_BURST_MS = 85;
const MAX_ANIMATED_JUMP_PX = 1400;
const MAX_STREAK_LEN_PX = 1400;

/**
 * Evaluates a cubic-bezier curve y(x) for x in [0, 1] via 4 Newton-Raphson iterations
 * so interrupting a mid-flight animation reads the exact visual coordinate without snap-back.
 */
function sampleCubicBezier(x: number, x1: number, y1: number, x2: number, y2: number): number {
  if (x <= 0) return 0;
  if (x >= 1) return 1;
  let t = x;
  for (let i = 0; i < 4; i++) {
    const inv = 1 - t;
    const bx = 3 * inv * inv * t * x1 + 3 * inv * t * t * x2 + t * t * t;
    const dbx = 3 * inv * inv * x1 + 6 * inv * t * (x2 - x1) + 3 * t * t * (1 - x2);
    if (Math.abs(dbx) < 1e-5) break;
    t = Math.min(1, Math.max(0, t - (bx - x) / dbx));
  }
  const inv = 1 - t;
  return 3 * inv * inv * t * y1 + 3 * inv * t * t * y2 + t * t * t;
}

/**
 * High-precision visual caret engine modeled directly after Obsidian Ninja Cursor (v0.0.14).
 *
 * - Classic: Immediate crisp caret positioning (zero animations). Also forced under prefers-reduced-motion.
 * - Smooth: Gentle 42–68ms cubic-bezier interpolation without directional streak.
 * - Ninja: Authentic Obsidian Ninja Cursor v0.0.14 physics — an 8px solid flyer block with an
 *   attached rotated gradient streak (`atan2(dx, y1 - y2) + PI/2`, `|sin(θ)|*8 + |cos(θ)|*h`,
 *   `transform-origin: 4px center`, `opacity: 0.5`) sweeping from (x1, y1) to (x2, y2) over
 *   75ms `cubic-bezier(0.34, 1.26, 0.84, 1)` and dissolving cleanly back into the 2px resting caret.
 *
 * The real CodeMirror document, selection, and input state always update immediately.
 * Only the compositor-driven visual overlay animates; native caret is restored during IME composition
 * and non-empty selections so there are never duplicate cursors.
 */
export function createCursorLayer(motion: CursorMotion): Extension {
  const plugin = ViewPlugin.fromClass(
    class {
      private layerEl: HTMLDivElement;
      private flyerEl: HTMLDivElement;
      private streakEl: HTMLDivElement;
      private caretEl: HTMLDivElement;
      private caretAnim: Animation | null = null;
      private flyerAnim: Animation | null = null;
      private blinkTimer: number | null = null;

      private hasPos = false;
      private curX = 0;
      private curY = 0;
      private animFromX = 0;
      private animFromY = 0;
      private animToX = 0;
      private animToY = 0;
      private animStart = 0;
      private animDuration = 0;
      private animIsNinja = false;
      private lastMoveAt = 0;
      private lastScrollTop = 0;
      private lastScrollLeft = 0;

      private pendingMoveKind: MoveKind = "passive";
      private suppressNextAnim = true;
      private reducedMotionQuery: MediaQueryList | null = null;
      private domComposing = false;
      private onCompositionStart: () => void;
      private onCompositionEnd: () => void;
      private measureSpec: {
        read: (view: EditorView) => CaretMeasure;
        write: (measured: CaretMeasure, view: EditorView) => void;
      };

      constructor(readonly view: EditorView) {
        this.reducedMotionQuery =
          typeof window !== "undefined" && typeof window.matchMedia === "function"
            ? window.matchMedia("(prefers-reduced-motion: reduce)")
            : null;

        const doc = view.dom.ownerDocument;
        this.layerEl = doc.createElement("div");
        this.layerEl.className = "sp-cursor-layer";
        this.layerEl.setAttribute("aria-hidden", "true");

        // Obsidian Ninja Cursor 0.0.14 flying 8px head + attached angled gradient streak child
        this.flyerEl = doc.createElement("div");
        this.flyerEl.className = "sp-ninja-flyer";
        this.flyerEl.style.visibility = "hidden";
        this.flyerEl.style.opacity = "0";

        this.streakEl = doc.createElement("div");
        this.streakEl.className = "sp-cursor-streak";
        this.streakEl.style.visibility = "hidden";
        this.flyerEl.appendChild(this.streakEl);
        this.layerEl.appendChild(this.flyerEl);

        // Resting 2px caret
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
        if ((!this.caretAnim && !this.flyerAnim) || this.animDuration <= 0) {
          return { x: this.curX, y: this.curY };
        }
        const elapsed = now - this.animStart;
        if (elapsed >= this.animDuration) {
          return { x: this.animToX, y: this.animToY };
        }
        // Obsidian keyframes reach x2 at offset 0.90
        const tRaw = elapsed / this.animDuration;
        const t = this.animIsNinja ? Math.min(1, tRaw / 0.9) : tRaw;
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
        if (this.flyerAnim) {
          this.flyerAnim.cancel();
          this.flyerAnim = null;
        }
        this.flyerEl.style.visibility = "hidden";
        this.flyerEl.style.opacity = "0";
        this.streakEl.style.visibility = "hidden";
        this.caretEl.style.opacity = "1";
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
          (this.caretAnim || this.flyerAnim) &&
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
            // Exact Obsidian Ninja Cursor (v0.0.14) motion physics:
            // An 8px solid flyer block (.x-cursor) + attached gradient tail (.x-cursor:after)
            // glides from (x1, y1) -> (x2, y2) in 75ms cubic-bezier(0.34, 1.26, 0.84, 1),
            // dissolving directly into the crisp 2px resting caret at landing.
            const duration = isBurst ? 65 : 75;
            const dyCartesian = prevVisual.y - y;
            const dragAngle = Math.atan2(dx, dyCartesian) + Math.PI / 2;
            const dragWidth = Math.min(dist, MAX_STREAK_LEN_PX);
            const dragHeight = Math.abs(Math.sin(dragAngle)) * 8 + Math.abs(Math.cos(dragAngle)) * h;
            const yOffset = (h - dragHeight) / 2;

            this.animFromX = prevVisual.x;
            this.animFromY = prevVisual.y;
            this.animToX = x;
            this.animToY = y;
            this.animStart = now;
            this.animDuration = duration;
            this.animIsNinja = true;

            this.flyerEl.style.visibility = "visible";
            this.flyerEl.style.height = `${h.toFixed(1)}px`;
            this.flyerEl.style.transform = `translate3d(${x.toFixed(2)}px, ${y.toFixed(2)}px, 0)`;

            this.streakEl.style.visibility = "visible";
            this.streakEl.style.width = `${Math.max(4, dragWidth).toFixed(1)}px`;
            this.streakEl.style.height = `${Math.max(4, dragHeight).toFixed(1)}px`;
            this.streakEl.style.top = `${yOffset.toFixed(2)}px`;
            this.streakEl.style.transform = `rotate(${dragAngle.toFixed(4)}rad)`;

            this.flyerAnim = this.flyerEl.animate(
              [
                {
                  transform: `translate3d(${prevVisual.x.toFixed(2)}px, ${prevVisual.y.toFixed(2)}px, 0)`,
                  opacity: 0,
                  offset: 0,
                  easing: "cubic-bezier(0.34, 1.26, 0.84, 1)",
                },
                {
                  opacity: 1,
                  offset: 0.04,
                },
                {
                  opacity: 0.95,
                  offset: 0.8,
                },
                {
                  transform: `translate3d(${x.toFixed(2)}px, ${y.toFixed(2)}px, 0)`,
                  opacity: 0.9,
                  offset: 0.9,
                },
                {
                  transform: `translate3d(${x.toFixed(2)}px, ${y.toFixed(2)}px, 0)`,
                  opacity: 0,
                  offset: 1,
                },
              ],
              {
                duration,
                easing: "linear",
              },
            );

            // Yield resting 2px caret opacity during the 75ms Ninja flight so only the
            // crisp 8px Ninja block + streak is visible (zero double cursor), dissolving
            // seamlessly back into the resting caret during the final 0.85 -> 1.0 overlap.
            this.caretAnim = this.caretEl.animate(
              [
                { opacity: 0, offset: 0 },
                { opacity: 0, offset: 0.85 },
                { opacity: 1, offset: 1 },
              ],
              {
                duration,
                easing: "linear",
              },
            );

            const activeFlyer = this.flyerAnim;
            activeFlyer.onfinish = () => {
              if (this.flyerAnim === activeFlyer) {
                this.flyerAnim = null;
                this.flyerEl.style.visibility = "hidden";
                this.flyerEl.style.opacity = "0";
                this.streakEl.style.visibility = "hidden";
              }
            };
          }

          if (this.caretAnim) {
            const active = this.caretAnim;
            active.onfinish = () => {
              if (this.caretAnim === active) {
                this.caretAnim = null;
                this.caretEl.style.opacity = "1";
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
          // Never let a follow-up geometryChanged / viewportChanged event overwrite
          // a pending active typing/nav animation in the same frame.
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
