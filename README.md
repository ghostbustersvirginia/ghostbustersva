# Ghostbusters Virginia — Website

> **⚠️ NOT YET OFFICIAL**
> This site is a **demo / prototype** built to seek approval from **Ghostbusters Virginia (GBVA)** Virginia's community Ghostbusters franchise.

Built with [Astro](https://astro.build), TypeScript, and markdown-based content.

**New here?** Start with [How This Website Works](#how-this-website-works) if you're non-technical.

## Docs by Audience

- **Ghostbusters team / non-developers:** This README (sections above: overview, ownership, updates, contacts).
- **Developers / technical setup:** `README.md`, `AGENT.md`, `copilot-instructions.md`, and `docs/prds/README.md`.
- **AI and planning docs:** `AGENT.md`, `copilot-instructions.md`, and `docs/prds/`.

---

## How This Website Works

This is a **static website** — think of it like a brochure that gets regenerated whenever we make changes, rather than a live app with a database behind it.

- **Core pages** (Home, About, Events, Press, Join, Contact, Donate) are built from template files and deployed as plain HTML.
- **Content** (events, gallery, page copy, settings) is stored as markdown and JSON files in `src/content/` and edited directly — no login required.
- When a developer pushes changes to the `main` branch, the site automatically rebuilds and deploys within minutes.
- The site rebuilds on a daily schedule so time-sensitive content (like event status) stays current.

Content lives in this repository as plain files. Edit them directly and push to `main` to trigger a rebuild.

---

## Ownership & Accounts

> **Note:** While this is still a demo, accounts and infrastructure are managed by the project creator. If the project is approved and moves to official status, ownership would transfer to the Ghostbusters Virginia organization so no single person is a single point of failure.

| Resource    | Current State                 |
| ----------- | ----------------------------- |
| Domain      | TBD — pending approval        |
| GitHub repo | Personal account (demo phase) |
| Hosting     | Vercel (demo deployment)      |

---

## How Updates Happen

| What                             | How                                                                        |
| -------------------------------- | -------------------------------------------------------------------------- |
| Add/edit an event                | Edit or create a file in `src/content/events/` and push to `main`          |
| Add gallery photos               | Edit or create a file in `src/content/gallery/` and push to `main`         |
| Change site-wide settings        | Edit `src/content/settings/site.json` and push to `main`                   |
| Update contact form destination  | Edit `contactFormActionUrl` in `src/content/settings/site.json`            |
| Change page copy (text/content)  | Edit the relevant JSON file in `src/content/page-copy/` and push to `main` |
| Change page layout/UX (template) | Edit the `.astro` file in `src/pages/`                                     |
| Deploy                           | Push to `main` — deploy is automatic via Vercel                            |

> **If the project moves forward:** We would adopt a feature-branch → pull-request → code-review workflow to keep changes clean and reviewable. For now during the demo phase, changes are committed directly to keep things simple.

---

## Adding and Editing Member Calendar Events (Officers)

The member calendar shows events from the GBVA Events Google Calendar, not the files in `src/content/events/`. Officers can add and change those events from the calendar itself.

To add an event:

1. Sign in at `/members/calendar` and click **New event** in the toolbar.
2. Fill in the title, and the chapter, "Gauging interest", date and time, location, description, and image as needed. It starts as tomorrow, 6 to 8 PM.
3. Click **Create event**. The calendar jumps to the new event and opens it, so you can check it or edit it.

As you type a location, Google suggests places; pick one to save the venue name and full address, or keep any text, such as "Discord". An event over several days becomes one event per day with the same hours, titled with the day, such as "(Saturday)", or "(Day 8)" for events longer than a week. Each later day links to the first. New events don't repeat; make a repeating series in Google Calendar. No email goes out: members see the event on the calendar and in `#events-calendar`, and RSVP as usual.

To edit an event:

1. Sign in at `/members/calendar`, open an event, and click **Edit**.
2. Change the title, chapter, "Gauging interest", date and time, location, description, or image right where they appear. Cancel or Escape asks before throwing changes away.
3. Click **Save**, or **Save and notify** to also email everyone who said Yes or Maybe. The button shows how many people that is. A plain Save sends no email.
4. For a repeating event, choose **This event** or **All events in the series**. A new date or time can only be saved to one event. Saving to all events replaces any week that had its own value, and the dialog says how many first.

Good to know:

- Everyone who RSVP'd keeps their answer, even when the time moves.
- If someone else changed the same field while you were editing, the dialog shows their version and keeps your other changes. Check the highlighted field and save again.
- Title and time changes update the `#events-calendar` lists in Discord, and the event's Discord thread gets its usual change notice.
- Events created on someone's personal calendar can't be edited here. Edit those in Google Calendar.
- Who can add and edit, the image folder, and the rest of the setup are in [docs/GOOGLE_CALENDAR_SETUP.md](docs/GOOGLE_CALENDAR_SETUP.md), step 12.

---

## Who to Contact / How to Request Changes

- **Want something changed on the site?** Open a GitHub Issue describing what you need, or message the project lead directly.
- **Found a bug?** Open a GitHub Issue with what you saw, what you expected, and what page it was on.
- **Want to help?** Review [AGENT.md](AGENT.md), [copilot-instructions.md](copilot-instructions.md), and [PRD Workflow](docs/prds/README.md).

---

## Team Quick Start

1. Edit content files directly in `src/content/` (events, gallery, page copy, or settings).
2. Commit your changes and push to `main`.
3. Wait for Vercel to rebuild (usually a few minutes).
4. Check the live site.

For day-to-day team use, this is all you need.

---

## Technical Docs (Developers)

- [.env.example](.env.example) — environment variable template
- [PRD Workflow](docs/prds/README.md)
- [AGENT.md](AGENT.md) — AI project guide
- [copilot-instructions.md](copilot-instructions.md) — implementation guardrails

### Internal Package: readyled

This project uses an internal package, `readyled` (`github:ghostbustersva/readyled`), to render the LED marquee.

- Purpose: centralize LED sign rendering logic (font readiness, canvas rasterization, LED image generation, and scroll animation).
- Integration point: `src/components/LEDScrollbar.astro` (Astro wrapper + package bridge).
- Required assets from package: `readyled/dist/readyled.js` and `readyled/dist/readyled.css`.

If dev server errors with missing `readyled/dist/readyled.css`, install dependencies and restart dev:

```bash
npm install
npm run dev
```

For handoff stability, keep `package-lock.json` committed and avoid changing the `readyled` dependency source unless there is a clear need.

### Canonical Origin and Preview Strategy

- Canonical URLs and sitemap generation use `SITE_URL`.
- Set `SITE_URL` to the primary production domain (for example: `https://ghostbustersva.org`).
- Preview deployments keep production canonical URLs and default to `noindex,nofollow` metadata.

---

## Content Editing

Content is stored as plain files in this repository. Edit them directly using a code editor or the GitHub web UI, then push to `main` to trigger a rebuild. No login required.

### Where Content Lives

| Content         | Location                         | Format   |
| --------------- | -------------------------------- | -------- |
| Events          | `src/content/events/`            | Markdown |
| Gallery entries | `src/content/gallery/`           | Markdown |
| Videos          | `src/content/videos/`            | JSON     |
| News            | `src/content/news/`              | JSON     |
| Page copy       | `src/content/page-copy/`         | JSON     |
| Site settings   | `src/content/settings/site.json` | JSON     |
| Images          | `public/images/`                 | JPG/PNG  |

### What Each File Controls

| Section       | What it controls                                                                                                            |
| ------------- | --------------------------------------------------------------------------------------------------------------------------- |
| Events        | Event listings — title, date, location, summary, images, status                                                             |
| Gallery       | Photo gallery entries — image, title, alt text, date                                                                        |
| Videos        | YouTube videos shown on the Press page (`/press`)                                                                           |
| News          | Press coverage / news links shown on the Press page (`/press`)                                                              |
| Page copy     | Per-page text fields for home/about/join/events/press/contact/donate/code-of-conduct (in `src/content/page-copy/`)          |
| Site Settings | Global values: site name/description, donate URL, contact email/phone, LED scrollbar text, nav/footer content, social links |

### Branch Workflow

For any content change:

1. Create a new branch off `main` (example: `content-home-hero-copy`).
2. Edit the relevant files.
3. Commit and push the branch.
4. Open a Pull Request on GitHub from that branch to `main`.
5. Review the Vercel preview deployment linked in the PR checks.
6. Click **Merge** — Vercel deploys `main` to production.

Committing directly to `main` is also allowed during the demo phase for small changes.

> **Image note:** `public/images/` is the single source of truth for site images.
