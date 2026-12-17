# Mew

Click the Batcat icon next to the date to open the **Mew** pill. Tap the orb (or **Tap to speak**) and start talking — there is no second screen or mode switch.

## How it works

- **Speak naturally (hands-free):** Mew listens with adaptive voice-activity detection, automatically sends when you finish speaking, and speaks back in a natural neural voice (**Fish Audio** when configured, **Gemini Native TTS** out of the box, or your device's best natural voice offline).
- **Real back-and-forth flow:** After Mew finishes answering, the orb smoothly opens for your next reply so you can have a continuous conversation. Tap the orb (or press `Space`) at any moment to interrupt Mew and speak right away. Say "thanks, that's all" or "bye" to wrap up cleanly.
- **Smart agent actions (with 1-tap Undo):**
  - *"Add a walk tomorrow from 6 am to 7 am for Gym"* — Mew adds it directly to tomorrow's page and confirms aloud, with an instant **Undo** button right in the conversation card.
  - *"Mark walk as done"* — Mew checks off the matching open task directly, with 1-tap **Undo**.
  - *"Open my calendar"* / *"Start a deep work session"* — Mew opens Calendar, Dashboard, Goals, Unfinished tasks, Today, Focus, or Deep Work immediately.
  - *"Remember that I want morning briefings under three sentences"* — Mew saves the preference to your account memory with 1-tap **Undo**.
- **Type anytime:** Tap the keyboard icon on the pill to type directly to Mew. When signed out or offline, the same pill works as a fast local quick-capture bar.

## Try it

- *"What is left today? Give me the next two things I can realistically finish."*
- *"Add a walk tomorrow from 6 am to 7 am for Gym."*
- *"Mark walk as done and open my calendar."*
- Enable **Search my pages** in Mew settings (sliders icon) and ask *"What did I write about the orchard project?"*
- *"I fell behind today. Help me restart with one small step."*

## Controls & Privacy

Tap the sliders icon on the Mew pill to adjust:
- **Natural voice** (on by default) — spoken neural voice replies.
- **Hands-free conversation** (on by default) — auto-listen after Mew finishes speaking.
- **Share task context** (on by default) — bounded overview of today's tasks, schedule, categories, and goals.
- **Search my pages** (off by default) — local BM25 keyword retrieval (up to 4 excerpts of 360 chars each, ignoring Trash).
- **Memory** — up to 12 explicit account preferences stored in Supabase (`sp_mew_memory`), with Save and Forget controls.

## Implementation

- Voice & VAD engine: [voice-engine.ts](src/features/companion/voice-engine.ts)
- Unified Mew pill UI: [mew-pill.tsx](src/features/companion/mew-pill.tsx)
- Workspace context & undoable smart actions: [mew-context.ts](src/features/companion/mew-context.ts)
- Coaching instructions: [coach.ts](supabase/functions/mew-capture/coach.ts)
- Neural TTS (Fish Audio + Gemini Native TTS): [tts.ts](supabase/functions/mew-capture/tts.ts)
- Deployment & secrets guide: [SETUP.md](supabase/functions/mew-capture/SETUP.md)
