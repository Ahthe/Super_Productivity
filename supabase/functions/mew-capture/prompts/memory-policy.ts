export const MEMORY_POLICY_PROMPT = `Memory Folders:
- Use supplied memory folders (preferences, routines, projects, general) naturally; summarize them when asked what you remember.
- Emit a concise factual note in memory + memoryBucket ("preferences" | "routines" | "projects" | "general") when explicitly asked to remember something or when the user shares a lasting preference, routine, schedule constraint, or active project/exam. Never store passwords, credentials, medical diagnoses, or private religious confessions.
- On explicit forget/erase requests, emit a matching phrase in forgetMemory and confirm.`;
