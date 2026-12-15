import type { Extension } from "@codemirror/state";
import { EditorView, ViewPlugin, type ViewUpdate } from "@codemirror/view";
import type { CursorMotion } from "../../../utils/hooks/use-cursor-motion";

type CaretMeasure =
  | { visible: false }
  | {
      visible: true;
      x: number;
      y: number;
      h: number;
    };

type MoveKind = "typing" | "nav" | "passive";

const LONG_JUMP_PX = 240;
const MAX_VERTICAL_JUMP_LINES = 2.6;
const WRAP_DY_FACTOR = 0.65;
const WRAP_DX_PX = 100;
const RAPID_BURST_MS = 85;
const BLINK_IDLE_MS = 540;

/**
 * Transform-based CodeMirror 6 caret engine supporting Classic, Smooth, and Ninja motion.
 *
 * Calibrated motion targets:
 * - Rapid typing burst: 36ms (Smooth) / 44ms (Ninja) — within 35–50ms
 * - Normal typing:      58ms (Smooth) / 66ms (Ninja) — within 55–75ms
 * - Arrow navigation:   70ms (Smooth) / 78ms (Ninja) — within 65–85ms
 * - Large jumps / wraps / scrolling / reduced motion: Immediate (no catch-up or cross-paragraph sweep)
 * - IME composition & non-empty selections: Yields cleanly to native browser caret/handles
 */
export function createCursorLayer(motion: CursorMotion): Extension {
  const plugin = ViewPlugin.fromClass(
    class {
      layerEl: HTMLDivElement;
      caretEl: HTMLDivElement;
      hasPos = false;
      curX = 0;
      curY = 0;
      animFromX = 0;
      animFromY = 0;
      animToX = 0;
      animToY = 0;
      animStart = 0;
      animDuration = 0;
      anim: Animation | null = null;
      lastMoveAt = 0;
      blinkTimer: number | null = null;
      suppressNextAnim = true;
      pendingMoveKind: MoveKind = "passive";
      reducedMotionQuery: MediaQueryList | null;
      measureSpec: {
        read: (view: EditorView) => CaretMeasure;
        write: (measured: CaretMeasure, view: EditorView) => void;
      };

      constructor(readonly view: EditorView) {
        this.reducedMotionQuery =
          typeof window !== "undefined" && typeof window.matchMedia === "function"
            ? window.matchMedia("(prefers-reduced-motion: reduce)")
            : null;

        this.layerEl = view.dom.ownerDocument.createElement("div");
        this.layerEl.className = "sp-cursor-layer";
        this.layerEl.setAttribute("aria-hidden", "true");

        this.caretEl = view.dom.ownerDocument.createElement("div");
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
        view.requestMeasure(this.measureSpec);
      }

      readCaret(view: EditorView): CaretMeasure {
        if (!view.hasFocus || view.composing) return { visible: false };
        const { ranges, main } = view.state.selection;
        if (ranges.length !== 1 || !main.empty) return { visible: false };

        const coords = view.coordsAtPos(main.head, main.assoc || 1);
        if (!coords) return { visible: false };

        const scrollRect = view.scrollDOM.getBoundingClientRect();
        const x = coords.left - scrollRect.left + view.scrollDOM.scrollLeft;
        const y = coords.top - scrollRect.top + view.scrollDOM.scrollTop;
        const rawH = coords.bottom - coords.top;
        const h = rawH > 4 ? rawH : view.defaultLineHeight;

        return { visible: true, x, y, h };
      }

      currentVisualPos(now: number): { x: number; y: number } {
        if (!this.anim || this.animDuration <= 0) {
          return { x: this.curX, y: this.curY };
        }
        const elapsed = now - this.animStart;
        if (elapsed >= this.animDuration) {
          return { x: this.animToX, y: this.animToY };
        }
        const t = Math.max(0, Math.min(1, elapsed / this.animDuration));
        const eased = 1 - (1 - t) * (1 - t) * (1 - t);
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

      cancelAnim() {
        if (this.anim) {
          this.anim.cancel();
          this.anim = null;
        }
        this.animDuration = 0;
      }

      writeCaret(measured: CaretMeasure, view: EditorView) {
        const moveKind = this.pendingMoveKind;
        this.pendingMoveKind = "passive";

        if (!measured.visible) {
          this.cancelAnim();
          this.caretEl.style.visibility = "hidden";
          view.dom.classList.remove("sp-custom-caret-active");
          this.hasPos = false;
          return;
        }

        view.dom.classList.add("sp-custom-caret-active");
        const { x, y, h } = measured;
        const now = performance.now();
        const prevVisual = this.hasPos ? this.currentVisualPos(now) : { x, y };

        this.caretEl.style.visibility = "visible";
        this.caretEl.style.height = `${h.toFixed(1)}px`;

        const dx = x - prevVisual.x;
        const dy = y - prevVisual.y;
        const dist = Math.hypot(dx, dy);

        const isLargeJump = dist > LONG_JUMP_PX || Math.abs(dy) > h * MAX_VERTICAL_JUMP_LINES;
        const isWrapJump = Math.abs(dy) >= h * WRAP_DY_FACTOR && Math.abs(dx) > WRAP_DX_PX;
        const prefersReduced = this.reducedMotionQuery?.matches ?? false;

        const canAnimate =
          motion !== "classic" &&
          !prefersReduced &&
          this.hasPos &&
          !this.suppressNextAnim &&
          moveKind !== "passive" &&
          dist >= 0.75 &&
          !isLargeJump &&
          !isWrapJump &&
          typeof this.caretEl.animate === "function";

        this.cancelAnim();
        this.caretEl.style.transform = `translate3d(${x.toFixed(2)}px, ${y.toFixed(2)}px, 0)`;

        if (canAnimate) {
          const isBurst = now - this.lastMoveAt < RAPID_BURST_MS;
          if (motion === "smooth") {
            const duration = moveKind === "nav" ? (isBurst ? 48 : 70) : isBurst ? 36 : 58;
            this.animFromX = prevVisual.x;
            this.animFromY = prevVisual.y;
            this.animToX = x;
            this.animToY = y;
            this.animStart = now;
            this.animDuration = duration;
            this.anim = this.caretEl.animate(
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
            // Ninja cursor: responsive directional stretch inspired by Obsidian Ninja Cursor 0.0.14
            const duration = moveKind === "nav" ? (isBurst ? 56 : 78) : isBurst ? 44 : 66;
            const horizontal = Math.abs(dy) < h * 0.5;
            const midX = prevVisual.x + dx * 0.52;
            const midY = prevVisual.y + dy * 0.52;
            const midTransform = horizontal
              ? `translate3d(${midX.toFixed(2)}px, ${midY.toFixed(2)}px, 0) scaleX(${Math.min(
                  isBurst ? 1.85 : 2.5,
                  1 + Math.min(dist, 92) / 30,
                ).toFixed(2)}) scaleY(0.95)`
              : `translate3d(${midX.toFixed(2)}px, ${midY.toFixed(2)}px, 0) scaleX(0.92) scaleY(${Math.min(
                  1.45,
                  1 + Math.min(dist, 92) / 150,
                ).toFixed(2)})`;

            this.animFromX = prevVisual.x;
            this.animFromY = prevVisual.y;
            this.animToX = x;
            this.animToY = y;
            this.animStart = now;
            this.animDuration = duration;
            this.anim = this.caretEl.animate(
              [
                {
                  transform: `translate3d(${prevVisual.x.toFixed(2)}px, ${prevVisual.y.toFixed(2)}px, 0) scaleX(1) scaleY(1)`,
                },
                { transform: midTransform, offset: 0.34 },
                { transform: `translate3d(${x.toFixed(2)}px, ${y.toFixed(2)}px, 0) scaleX(1) scaleY(1)` },
              ],
              {
                duration,
                easing: "cubic-bezier(0.34, 1.26, 0.84, 1)",
              },
            );
          }
          if (this.anim) {
            const active = this.anim;
            active.onfinish = () => {
              if (this.anim === active) {
                this.anim = null;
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
        this.hasPos = true;
        this.suppressNextAnim = false;
      }

      update(update: ViewUpdate) {
        const activeMove = update.docChanged || update.selectionSet;
        const passiveShift = update.focusChanged || update.geometryChanged || update.viewportChanged;
        if (!activeMove && !passiveShift) return;

        // Track pointer/large-jump navigation vs typing vs arrow navigation cleanly
        const isPointerSelect = update.transactions.some((tr) => tr.isUserEvent("select.pointer"));
        const isPasteOrUndo = update.transactions.some(
          (tr) => tr.isUserEvent("input.paste") || tr.isUserEvent("undo") || tr.isUserEvent("redo"),
        );

        if (!activeMove && passiveShift) {
          this.suppressNextAnim = true;
          this.pendingMoveKind = "passive";
        } else if (update.focusChanged || isPointerSelect || isPasteOrUndo) {
          this.suppressNextAnim = true;
          this.pendingMoveKind = "passive";
        } else if (update.docChanged) {
          this.pendingMoveKind = "typing";
        } else {
          this.pendingMoveKind = "nav";
        }

        update.view.requestMeasure(this.measureSpec);
      }

      destroy() {
        this.cancelAnim();
        if (this.blinkTimer !== null) {
          window.clearTimeout(this.blinkTimer);
          this.blinkTimer = null;
        }
        this.view.dom.classList.remove("sp-custom-caret-active");
        this.layerEl.remove();
      }
    },
  );

  // Immediately yield to native caret on IME composition boundaries
  const imeGuard = EditorView.domEventHandlers({
    compositionstart(_event, view) {
      view.dom.classList.remove("sp-custom-caret-active");
    },
    compositionend(_event, view) {
      view.requestMeasure();
    },
  });

  return [plugin, imeGuard];
}

export const customCursorLayer: Extension = createCursorLayer("ninja");
