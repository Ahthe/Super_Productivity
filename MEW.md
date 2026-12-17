# Mew

Sign in, open Batcat next to the date, then choose **Ask Mew · Gemini**. The first pill is quick capture. It uses browser dictation and can still add a task when Gemini is unavailable. The orb inside Ask Mew uses the Gemini recording path. Tap to record and again to send, or use Cancel to discard an unfinished recording. Clips stop at 30 seconds. Use **Speak replies** for automatic readout or **Read aloud** for a single answer. Speech output depends on the device's speech synthesis.

## Try it

- Turn on **Share task context** and ask “What is left today? Give me the next two things I can realistically finish.”
- “Add a walk tomorrow from 6 am to 7 am for Gym.” Check the date, category and time before pressing Add. Use an existing goal or category name. To clarify or correct a proposal, send a follow-up before adding.
- Turn on **Search my pages** and ask “What did I write about the orchard project?” Expand Sources to check the dated snippets. Use a distinctive keyword if nothing matches.
- “I fell behind today. Help me restart with one small step.”
- “Remember that I want morning briefings under three sentences.” Review the suggestion, then choose Save memory. You can also enter a preference directly in **Memory**. Use Forget to remove it.

## What is shared

- The app sends the current request, local time, timezone, language, app command names, up to three recent exchanges and approved memories to the authenticated Edge Function and Gemini. The app keeps recent exchanges only for the current conversation. Turning sharing options on or off clears prior conversational context. Audio is transcribed before asking the assistant so page retrieval can run locally.
- **Share task context** includes completion counts, samples of tasks and their times, category and goal aliases and progress. This is a bounded overview of the synced workspace, not a live query against external calendars.
- **Search my pages** ranks text locally with BM25. It includes up to four matching excerpts of up to 360 characters each, with the source page and line. It ignores Trash. This is keyword retrieval, so a paraphrase may miss a relevant passage. Avoid enabling it for sensitive workspaces. The credential pattern filter cannot guarantee redaction.
- Up to twelve explicit memories of 200 characters each are kept per account in Supabase. They are fetched on opening the assistant and refreshed before requests. Forget removes the stored preference. It cannot retract earlier requests. The workspace reset trigger clears saved memories.
- Personal notes and recordings are not written to a server-side chat archive by this app. External services have their own data handling terms. Cloud usage may incur charges or hit quotas.

## Implementation

The coaching instructions live in [coach.ts](supabase/functions/mew-capture/coach.ts). The workspace overview and task formatter live in [mew-context.ts](src/features/companion/mew-context.ts). Retrieval is in [retrieve.ts](src/features/companion/retrieve.ts). See the [function guide](supabase/functions/mew-capture/SETUP.md) for deployment details. Keep all provider secrets in Supabase.

Mew can propose new tasks. It cannot silently perform commands, delete notes, change settings, send mail or edit external calendars. Normal calendar synchronization rules apply after you add a time block.
