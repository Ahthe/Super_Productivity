# Super Productivity

A quiet, offline-first Markdown paper for daily tasks, goals, streaks, inline modules, time blocking, and cross-device synchronization.

## Features

- **Minimalist Markdown paper** built on CodeMirror 6 with single/multi pages, five-page dock, snapshots, task flush, and Picture-in-Picture Float mode.
- **Goals & streaks** with hashtag inheritance (`#gym`, `#walking`), quantity/duration/completion/consistency tracking, and an adaptive Ardeo-inspired activity dashboard.
- **Inline slash modules** (`/heatmap`, `/dashboard`, `/progress`, `/calendar`) that can be temporary or pinned.
- **Time-blocking calendar** with Day, Week, Month, and Agenda views, drag-to-create/move/resize, overnight blocks, and daylight-saving handling.
- **Offline-first cross-device sync** powered by Supabase Auth, PostgreSQL with Row Level Security, Realtime, and a persistent IndexedDB outbox — while keeping Guest Mode 100% functional without credentials.

## Quick Start

```bash
pnpm install --frozen-lockfile
pnpm dev
```

For cross-device authentication and sync setup, see:
- [Supabase Setup Guide](docs/SUPABASE_SETUP.md)
- [Sync Architecture](docs/SYNC_ARCHITECTURE.md)
- [Implementation Plan](docs/SUPER_PRODUCTIVITY.md)
- [Build Log](docs/BUILD.md)

## Attribution & License

Built on [Ephe](https://github.com/unvalley/ephe) (MIT) with calendar snapping utilities adapted from [Analog](docs/ANALOG-LICENSE) (MIT). See [LICENSE](LICENSE).
