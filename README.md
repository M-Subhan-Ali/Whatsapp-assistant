# WhatsApp AI Assistant

A multi-tenant AI assistant that lets small businesses take orders, answer questions and book appointments on WhatsApp, in the customer's own language, around the clock.

> **Status: in active development.** The core messaging platform is built and tested. The AI conversation engine, owner dashboard and bookings are next.

## The idea

Most small businesses already run on WhatsApp, but every message still needs a person to answer it. This project puts an AI assistant in front of that inbox. Customers chat naturally in Urdu, Roman Urdu or English, and the assistant handles the routine work. Anything uncertain is handed to the owner.

One platform serves many businesses. Adding a new client is configuration, not new code: their number, their menu or services, and their settings.

## What it will do

- **Take orders** from chat, with totals and prices calculated by the system, never guessed by the AI
- **Understand voice notes** and confirm the order back in text before anything is saved
- **Book appointments** with live availability and no double bookings
- **Hand off to a human** for complaints, refunds and anything it is unsure about
- **Give owners a dashboard** to see orders and chats, take over a conversation, and get alerts and daily summaries
- **Give the operator an admin view** of usage and cost per client, without access to customer conversations

## Engineering principles

- **Tenant isolation by design.** Every business's data is separated at the database level, and isolation is verified by automated tests that run on every change.
- **Reliable by default.** Incoming messages are processed through a durable queue. Retries are safe, duplicates are ignored, and messages are never silently lost.
- **Business rules live in code.** Prices, totals and order saving are deterministic code paths, never left to a language model.
- **Provider-agnostic.** WhatsApp, speech-to-text and the language model sit behind swappable interfaces, so the product can change providers without a rewrite.
- **Tested end to end.** A fast automated suite and continuous integration guard every change.

## Architecture at a glance

A TypeScript monorepo with a small number of focused parts:

| Part | Role |
| --- | --- |
| API | Receives events from WhatsApp, validates them and hands them to the queue |
| Worker | Runs the conversation logic and sends replies |
| Dashboard | Owner and admin web interface *(planned)* |
| Shared packages | Database layer and common domain logic |

**Stack:** TypeScript, Node.js, PostgreSQL, a Postgres-backed job queue, pnpm workspaces with Turborepo, Docker for local services, and GitHub Actions for CI.

## Progress

| Area | Status |
| --- | --- |
| Monorepo, tooling, CI | Done |
| Database schema with per-tenant isolation and isolation tests | Done |
| Messaging pipeline: inbound handling, queueing, outbound sending, delivery tracking | Done |
| Encrypted credential storage | Done |
| AI conversation engine (orders, menu search, guardrails) | Next |
| Evaluation suite for conversation quality | Next |
| Voice-note ordering | Planned |
| Owner dashboard and alerts | Planned |
| Bookings | Planned |
| Admin panel and client onboarding | Planned |
| Voice calls | Exploring |

## License

Proprietary. Copyright (c) 2026 M-Subhan-Ali. All rights reserved. See [LICENSE](LICENSE). No permission is granted to use, copy, modify or redistribute this code.
