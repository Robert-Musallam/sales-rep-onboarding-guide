# RNB Onboarding

> ⚠️ **The admin screens in this repo are switched off (since 2026-10-19).**
> `/reps`, `/settings`, `/training` and the rest redirect to
> [`gcv-renewals`](https://github.com/Robert-Musallam/gcv-renewals) under
> `/rnb/*` (Holding OS → RNB), where they are edited and used. This deployment
> stays up because it serves the `/my/<token>` and `/intake/<token>` links
> people already hold and owns the Microsoft sign-in (`/login` exists only for
> that consent). **What this repo still owns and where changes go
> live:** `worker/` (the Mac mini, `git pull` in `~/rnb-onboarding`),
> `supabase/functions/jotform-webhook` (edge-function deploy) and
> `supabase/migrations/` (`npm run migrate` on the Mac). Do not edit `app/`,
> `modules/` or `components/` here.

Rock N Block's sales-rep onboarding brain: one webapp that owns the pipeline,
runs the automations natively (Dialpad SMS, Microsoft user/Teams/email, Housecall
Pro, Jotform), and gates readiness behind a training curriculum + test. Replaces
the Jotform×3 + Make.com + Google Sheet chain.

> 📖 The original static **Manager's Guide** this repo started as now lives at
> [`public/guide/index.html`](public/guide/index.html) and is served by the app
> at `/guide/index.html` (no login required).

## Architecture (inherited from GCVPM OS / gcv-renewals)

- **Next.js 16 App Router** on Vercel · Tailwind v4 · hand-rolled primitives
  (`components/os/`) · section registry (`lib/os/sections.ts`)
- **Supabase** (RNB account): schemas `onboarding`, `training`, `shared`;
  RLS all-authenticated; `shared.entity_activity` audit timeline
- **Outbox pattern**: API routes never touch external services — they insert
  `onboarding.outbox` rows; the **worker** (`worker/`, launchd on the mac mini,
  60s single-pass) executes them via connectors behind the gate stack
  (dry-run default → kill switch → pilot allowlists). A thrown action retries
  with exponential backoff (2/4/8/16 min, then `failed` + alert); a `WAIT: `
  error instead retries every 10 min for up to 6 h — the welcome email uses
  it while Exchange provisions the rep's mailbox, because Graph accepts mail
  for an unprovisioned address and Exchange bounces it later to the sender.
- **Company directory mirror** (`worker/directory-sync.ts`): once an hour the
  worker reads all five sheets of "Rock N Block Company Directory.xlsx" and
  upserts Academy's `public.directory_people` (project `academy`, env
  `ACADEMY_SUPABASE_URL` / `ACADEMY_SUPABASE_SERVICE_ROLE_KEY` on the Mac).
  The workbook is the master; rows it no longer has are marked inactive, never
  deleted. Last run: `app_settings.company_directory_synced_at`. Column G
  "Start Date" (first filled by `scripts/directory_start_dates.ts` from
  `employee_teams_chats.created_at`; the welcome writes the intake's start date
  for new reps) mirrors to `start_date`.
- **RNB Academy user** (not automated yet): new reps get an Academy login
  through the roster API, `POST https://www.rocknblockacademy.com/api/roster`.
  See [docs/academy-roster-api.md](docs/academy-roster-api.md).
- **Birthday / anniversary greetings** (`worker/greetings.ts`): once a day after
  `greetings_hour` local time (`greetings_timezone`), the worker reads the
  mirror and posts one Teams message per person per kind into
  `greetings_chat_id`, for the job titles in `greetings_job_titles`, using the
  `teams.birthday` / `teams.anniversary` templates. Approximate start dates
  (notes say "table backfill") never count as anniversaries. Record and
  idempotency: `onboarding.directory_greetings`. Dry run:
  `npx tsx scripts/greetings_dry_run.ts --date=YYYY-MM-DD [--check-chat]`.
- **Brand culture invite** (`teams.brand_culture_invite`): a 1:1 Teams message to each
  new rep from its own sender's account, not the admin's. Off by default. SETUP.md §2b.
- **Onboarding start notice** (`teams.notify_onboarding_start`): an automated 1:1 Teams
  message from the admin account when a rep is registered, by any form. Queued by
  `sweepOnboardingStartNotices` (`worker/sweeps.ts`). `onboarding_start_notice_since`
  is the switch: `""` = off, a timestamp = on for reps registered after it. Recipient:
  `onboarding_start_notice_to_upn` and `onboarding_start_notice_to_name`.
- **Onboarding done notice** (`teams.notify_onboarding_done`): a second one to the same
  person, queued when the brand culture invite to the rep went out.
  `onboarding_done_notice_mode`: `"off"` or `"on"`.
- **Connectors** (`worker/connectors/`): Graph (app-only + delegated for chat
  sends), Dialpad, HCP (keys resolved from `public.office_configs` per
  territory), Jotform
- **Rep hub** (`/my/<token>`): tokenized page per rep — progress, curriculum,
  readiness test. No login needed.
- **Edge function** `jotform-webhook`: ingests the rep-info form 24/7.

## Flow

```
/intake (manager) ──► rep + checklist created ──► outbox: prefill Jotform + SMS invite
rep submits info form ──► edge fn ──► status=info_submitted ──► Teams notify + Gusto SMS
☑ Gusto           ──► create M365 user (temp password in drawer)
☑ M365 license    ──► 1:1 DM · Phone Room chat+roster · territory chats ·
                      compat employee_teams_chats row · company announcement ·
                      welcome email (configurable sender) · app-download SMS ·
                      row in the SharePoint company directory workbook
☑ HCP user        ──► create HCP employee (territory API key)
☑ Business cards  ──► request email to configured contact
rep passes final quiz ──► training item auto-completes
```

## Develop

```bash
npm install
cp .env.example .env.local   # fill (SETUP.md)
npm run dev
npm run worker:once           # one outbox pass, respects gates
```

## Deploy / operate

- Webapp: Vercel (GitHub integration, zero config)
- Migrations: `supabase/migrations/` — apply with `npm run migrate`
  (`npm run migrate:status` lists pending ones). Runs through the Management API
  with the `SUPABASE_ACCESS_TOKEN` from `.env.local`, so it needs neither a
  linked CLI nor the database password, and records each file in
  `supabase_migrations.schema_migrations` — the table `supabase db push` reads,
  so the two stay compatible. **Writing a migration is not applying it**: run
  `npm run migrate` after any merge that adds one.
- Worker: `ops/install_worker.sh` (launchd `com.rnb.onboarding-worker`)
- Runbook + credentials checklist: **SETUP.md**
- Portability: everything is env + migrations; new machine = repo + `.env.local`
  + install script; new Supabase account = dump/restore + re-point envs.
