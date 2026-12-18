<div align="center">

# ThinkRoom AI

**AI-native collaborative workspace — real-time chat rooms where an AI works alongside your team.**

[Frontend repo](https://github.com/siddpuhan/thinkroom-AI) · [Backend repo](https://github.com/siddpuhan/thinkroom-ai-backend)

</div>

---

## About

ThinkRoom AI combines real-time chat rooms with a background AI that turns conversations into structured knowledge. As your team chats, it extracts action items, captures notes and decisions, generates documents, and maintains a rolling summary of the discussion — so nothing gets lost in the noise.

Users can also @-mention specialized AI personas (architect, designer, security engineer, PM, mentor, debugger) for on-demand answers streamed in real time.

## Features

- **Real-time chat rooms** — create or join rooms with an ID; live messaging via Socket.IO
- **Automatic task extraction** — action items detected from conversation with priority, deadline, and confidence score
- **Note & document capture** — observations, risks, ideas, and decisions, plus generated meeting summaries and documents
- **Rolling summary & catch-up** — "while you were away" briefs for late joiners
- **AI personas** — @-mention 7 specialized experts with streaming responses
- **AI workspace panel** — manage tasks, notes, and documents without leaving the chat
- **Resource board** — post and filter needs and offers
- **Secure authentication** — Supabase Auth (Google OAuth + email/password), JWT-protected API, Row Level Security
- **PWA** — installable app with offline support

## Tech Stack

| Layer | Technologies |
|-------|--------------|
| Frontend | Next.js 16 (App Router), React 19, TypeScript, Tailwind CSS 4, Zustand, Socket.IO client, Framer Motion |
| Backend | Node.js, Express, Socket.IO, TypeScript, Zod, Helmet, Pino |
| Database | PostgreSQL (Supabase) with Row Level Security |
| AI | Groq Cloud (`openai/gpt-oss-120b`) |
| Auth | Supabase Auth (Google OAuth + email/password, JWT) |

## Architecture

```mermaid
graph LR
    A["Browser<br/>(Next.js + React)"] -- "REST / WebSocket" --> B["Express API<br/>+ Socket.IO"]
    B -- "SQL" --> C[("PostgreSQL<br/>via Supabase")]
    B -- "Inference" --> D["Groq Cloud<br/>(gpt-oss-120b)"]
    A -- "OAuth / JWT" --> E["Supabase Auth"]
```

- The Next.js app proxies `/api/*` and `/socket.io/*` to the backend (see `next.config.js`), avoiding CORS issues.
- Messages are broadcast through Socket.IO; a background worker debounces each room's conversation and sends the recent message window to Groq.
- Extracted tasks, notes, documents, and the rolling summary are persisted to PostgreSQL and broadcast back to the room in real time.

## Local Development

### Prerequisites

- Node.js 20.9+
- pnpm (`npm install -g pnpm`)
- A [Supabase](https://supabase.com/) project
- A [Groq API key](https://console.groq.com/)

### Setup

```bash
# 1. Clone and install
git clone https://github.com/siddpuhan/thinkroom-AI.git
cd thinkroom-AI
pnpm install

# 2. Configure environment
cp .env.example .env.local            # frontend
cp server/.env.example server/.env    # backend
```

Fill in the values (tables below). Then create the database schema by running the SQL files in `supabase/migrations/` in order in the Supabase SQL Editor (or via `supabase db push`), and enable the Google provider under **Authentication → Providers**.

```bash
# 3. Start the backend (port 5000)
cd server
pnpm dev

# 4. Start the frontend (port 3000, in a new terminal from the project root)
pnpm dev
```

Open [http://localhost:3000](http://localhost:3000).

### Environment Variables

Frontend — `.env.local`:

| Variable | Description |
|----------|-------------|
| `NEXT_PUBLIC_SUPABASE_URL` | Supabase project URL |
| `NEXT_PUBLIC_SUPABASE_ANON_KEY` | Supabase anon key |
| `NEXT_PUBLIC_API_URL` / `NEXT_PUBLIC_SOCKET_URL` | Backend URL (default `http://localhost:5000`) |
| `GROQ_API_KEY` | Groq API key |

Backend — `server/.env`:

| Variable | Description |
|----------|-------------|
| `PORT` | Backend port (default `5000`) |
| `SUPABASE_URL` / `SUPABASE_ANON_KEY` | Supabase credentials |
| `DATABASE_URL` | PostgreSQL connection string |
| `GROQ_API_KEY` | Groq API key |
| `SUPABASE_SERVICE_ROLE_KEY` | Optional — admin operations |

### Scripts

```bash
pnpm install --frozen-lockfile  # reproducible workspace install (frontend + server)
pnpm dev                        # frontend dev server (port 3000)
pnpm build && pnpm start        # production build & serve
pnpm lint                       # ESLint
pnpm type-check                 # typecheck frontend + server
```

Provider-free backend unit tests (when `server/.env` is not present, supply non-production placeholder values for `SUPABASE_URL`, `SUPABASE_ANON_KEY`, `DATABASE_URL`, and `GROQ_API_KEY` because `server/config/env.ts` validates them on import):

```bash
pnpm --filter thinkroom-ai-backend run test:relevance      # 31 tests
pnpm --filter thinkroom-ai-backend run test:authorization  # 12 tests
pnpm --filter thinkroom-ai-backend run test:phase2         # 40 tests
pnpm --filter thinkroom-ai-backend run test:prefilter      # prefilter smoke check
```

## Project Structure

```
├── src/        # Next.js frontend (App Router, components, stores, hooks)
├── server/     # Express + Socket.IO backend (routes, services, AI pipeline)
├── supabase/   # SQL migrations
└── public/     # Static assets, PWA manifest, service worker
```

## Screenshots

| Landing page | Mobile |
|--------------|--------|
| ![Landing page](public/screenshots/landing-hero.png) | ![Mobile](public/screenshots/mobile-landing-hero.png) |

## Repository

- **Frontend:** <https://github.com/siddpuhan/thinkroom-AI>
- **Backend:** <https://github.com/siddpuhan/thinkroom-ai-backend>

## Author

Built by **Siddharth Puhan** — [GitHub](https://github.com/siddpuhan)
