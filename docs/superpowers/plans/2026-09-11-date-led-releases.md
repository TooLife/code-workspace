# Date-led releases implementation plan

**Goal:** Date-led release batches, with V1.9.12 as the last-published baseline.
**Architecture:** A transactional release planner owns all numbering; stable batch IDs retain requirement and workspace references. A shared preview/apply API prevents stale numbering confirmations. Date-first components replace manual-number forms.
**Stack:** Fastify, SQLite, React, React Query.

- Add baseline, publication and same-day order schema; preserve and back up data.
- Add date validation, patch rollover at 99, frozen published numbers and transactional preview/apply.
- Route creation, editing, splitting and requirement scheduling through the planner.
- Redesign date-grouped release list and date-first forms; add baseline settings and publication confirmation.
- Keep archive separate from publication; only published batches can newly archive.
- Exclude mutable display metadata from audit scope hashes; notifications use current batch metadata.
- Run the user-requested build and restart the idle local preview. No automated tests or actual audits in this task.
