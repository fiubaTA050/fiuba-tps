<!-- BEGIN:nextjs-agent-rules -->

# This is NOT the Next.js you know

This version has breaking changes — APIs, conventions, and file structure may all differ from your training data. Read the relevant guide in `node_modules/next/dist/docs/` (resolved from this file's directory; in monorepos the `next` package may not be visible from the repo root) before writing any code. Heed deprecation notices.

This block is written and re-added by `next dev` — verify at `node_modules/next/dist/server/lib/generate-agent-files.js`. Removing it from a diff only re-creates the uncommitted change; committing it with your work keeps the tree clean.

<!-- END:nextjs-agent-rules -->

# FIUBA Classroom

Port of GitHub Classroom — the archived Rails app `github-education-resources/classroom`
(MIT) — to Next.js on Vercel, for cátedra TA050. GitHub Classroom shuts down on
2026-08-28, so this replaces it.

**The original is the design authority.** Before designing anything, read the
corresponding Rails code: it settles questions faster than reasoning from
first principles, and it is what the teachers already expect to use. Clone it
if you do not have it. When this port deviates, the deviation is deliberate and
documented — say so in a comment naming the original file.

## Naming

The original's table and column names are kept so the port reads against the
reference code without mental translation. The confusing one:

- `organizations` is the **classroom**, not the GitHub organization.
- The GitHub org it belongs to is `organizations.github_id`.
- URLs are `/classrooms/...`, matching `resources :organizations, path: "classrooms"`.

## Deliberate divergences from the original

- **GitHub App instead of an OAuth App.** The original persisted every
  teacher's OAuth token in `users.token` and operated on the org with a random
  one. That column does not exist here: privileged calls use an installation
  token, minted on demand and never stored. The user's OAuth token lives only
  in the session JWT.
- **`organizations.installation_id` replaces `organization_webhook_id`.** The
  tenant is the App installation, not an org webhook.
- **Classrooms are named before creation.** The original generated
  `<org>-classroom-1` and let the teacher rename it on a later setup screen.
- **The org list comes from `GET /user/installations`**, so it only shows orgs
  where the App is installed. Orgs without it are reached through "install on
  another organization".
- **The classroom shell follows the live site, not the archived views.** The
  Rails code in this repo predates a redesign: classroom.github.com now tops a
  classroom with a breadcrumb, a title band and a tab bar with counters
  (Assignments · Students · TAs and Admins · Settings), where the archived
  views have a GeoPattern banner and a side menu. The cátedra uses the live one
  every day, so `components/ClassroomShell` and `components/ClassroomNav` copy
  its markup, and `app/globals.css` its `.UnderlineNav` / `.Counter` /
  `.breadcrumb-item` rules. Three tabs exist here: "TAs and Admins" is
  "Docentes", drawn only for a teacher, and Settings has nothing behind it
  yet. The shell is composed by each page instead of being
  a layout, because the new-assignment screen and the two assignment dashboards
  wear only the breadcrumb, the same as the live site, and a layout cannot opt
  a route out. **The screens inside the shell are still ported from the Rails
  views**: the live site changed the frame, not the flows, and its roster still
  says "Create roster", "Update students", "Add roster entries".
- **The assignment list inside the shell follows the live site too.** Its rows
  are not a `Box`: each is a full-width `border-top` row with the title, a
  `dot-fill` and Activo/Inactivo, the kind of assignment, a "Copiar link de
  invitación" button and two icon-only buttons. One divergence: the trash links
  to the edit screen's `#borrar` instead of opening a modal, because that is
  where deleting lives here (`docs/edicion-y-borrado-de-assignments.md`),
  painted red at rest where the live one is muted until hover. The row said
  whether the repos are public or private for a while; it was dropped, since
  the live row leaves it out and the edit screen is where that is checked.
- **The assignment dashboard follows the live site too**, for the same reason:
  header band, `StatTiles`, and one `.assignment-repo-list` row per student or
  team with its repository, last commit and commit count. Four things the live
  header carries are not ported and are not coming — Sync assignments (nothing
  propagates to existing repos, see below), autograding, Reuse assignment, and
  the `gh classroom clone` command. The live "Late" label is not on the
  dashboard yet — the deadline it needs exists now (see entregas below), the
  row that reads it does not. The per-team deadline extension is ported as an
  exemption from the entrega's close. Unlike the live one it has a required
  end date, after one with no end was forgotten in production — see
  "Extensión por alumno" in `docs/entregas.md`. The commit data for the whole cohort comes from
  `listRepositorySnapshots`, which asks
  GitHub for the repositories **by id** — GraphQL `nodes(ids:)` over node ids
  derived from the stored `databaseId` — in parallel batches of five, never one
  REST call per repository. It walked the organization's repositories instead
  until 2026-08-27, on the belief that the numeric ids could not be turned into
  node ids; that cost the commit history of all 127 repositories of
  `fiubaTA050-labs` to read the 13 of one assignment, and was 90% of a 5.2 s
  page. Measured after the change: 5.6 s → 0.55 s for those 13, with identical
  output on all four dashboards.
- **The invitation link a teacher copies is the short one**, `<host>/a/<key>`
  and `<host>/g/<key>`, ported from the original's ShortKey concern,
  `ShortUrlController` and `routes.rb:31-32`. The long key stays canonical: the
  short route only looks the invitation up and redirects, so links already
  handed out keep working, and an invitation with no short key — every one
  created before this existed — falls back to the long form, exactly as
  `InvitationHelper#invitation_key` does. One divergence: `short_key` is unique
  **in the database**, where the original leaves it to a
  `validates :short_key, uniqueness: true` that races.
- **The dashboard's filters run in the browser**, where the live site puts them
  in the URL — its "Clear current search query, filters, and sorts" is a plain
  link back to the assignment path, because Rails re-renders from the database.
  Here the page is `force-dynamic` and its rows cost a GitHub query, so a filter
  in the URL would re-run that query on every keystroke. The live
  "Passing/Failing" reads the grading worker's verdict on the open entrega —
  every test `passed` — and, with the "Passed students" tile, only appears
  where an entrega has an autograder; a submission not graded yet is neither,
  where the live site would call it failing — the tile's bar leaves it grey
  instead of red, since grading here only starts once an entrega closes.
- **Its pagination runs in the browser too**, over the rows the filters left.
  The original paginates with Kaminari (`shared/_pagination` over the
  `app/views/kaminari/` partials) and the live site still does, 30 rows to a
  page — `components/Pagination` copies that markup, and the window it draws is
  Kaminari's default `window: 4` with `outer_window: 0`. What it cannot copy is
  the `?page=` link: the query behind the page is the same one a filter would
  re-run. Two small divergences follow from that — the page numbers are
  `<button>`s, so `app/globals.css` repeats Primer's `.pagination a` rules for
  them, and the `<h2 class="sr-only">` the live site nests inside the `nav` is
  an `aria-label` instead, because as its first child that heading pushes
  "Previous" into the `:nth-child(2)` that Primer hides under 544px.
  The roster's two tabs paginate through the same component, 20 rows to a page
  — Kaminari's default, which only the assignment dashboard overrides — each
  tab holding its own page number, as `roster_entries_page` and
  `unlinked_users_page` do in `orgs/rosters/show.html.erb`. There the whole
  roster is server-rendered and the browser hands out a page of it, so the cost
  is not a request but the teacher's find-in-page over the rows off the page.
- **Joining the roster takes a confirmation, and its list filters as the
  student types.** `shared/_shared_join_roster.html.erb` makes every entry its
  own one-click form over an unfiltered list: fine for thirty students, a hunt
  through a wall of padrones for a few hundred, and a mis-click links the
  account to someone else's identifier, which only the teacher can undo.
  `components/JoinRosterForm` selects on click and links on "Confirmar".
- **The classroom index is the original's card grid**, `_organization_filters`
  over `_organization_card_layout`, which is still what the live site renders —
  a two-column grid of cards, each with a coloured band, a kebab menu, the
  title over the GitHub org login and up to five assignments. Two divergences.
  The band was a GeoPattern seeded on the classroom id, green when active and
  grey when archived; the live site replaced it with a flat band in those two
  colours and this follows it, so no pattern-generation library is needed. And
  its filters run in the browser for the same reason the dashboard's do: the
  page is `force-dynamic` and every render costs `GET /user/installations` plus
  a call per org, where the original re-rendered from the database
  (`organizations#search`). The kebab is what archives a classroom — every
  writer already refuses to run on an archived one, and this is the only screen
  that sets the flag.
- **"Entregado" is one commit of the student's own**, and the count on the
  dashboard is net of the commit the repository was created with. Neither rule
  is the original's. Its `SharedAssignmentRepoView#submission_succeeded?` is
  `deadline&.passed? && submission_sha.present?`, a label that could only ever
  appear after a deadline; the live site has since moved to a commit-based
  reading ("Submitted: students who've committed to repository") and this
  follows it. It is about to gain a third state: a student who **confirmed**
  their entrega (see below) is a stronger fact than a student who pushed, and
  the dashboard does not read it yet. Its `AssignmentRepoable#number_of_commits` subtracts the *starter
  code repository's* commit count, which is right only on its importer path:
  this port always calls `POST /repos/.../generate`, and GitHub squashes a
  template into a single "Initial commit" whatever its history — measured, a
  starter of 2 commits gives a student repo of 1, so the original's formula
  would give -1. The baseline is 1 with starter code and 0 without.
- **The student declares their submission; nothing freezes it on a timer.**
  The original has no submission of the student's own: `DeadlineJob` walks the
  repositories when a deadline passes and stores whatever HEAD the worker finds
  when it wakes up. Here the student names a ref of their repository — a
  branch, a tag, a sha, `main~2` — and confirms, which resolves it and freezes
  the SHA. *Not confirming is not submitting.* The inversion is deliberate and
  measured: commit dates are forgeable, GraphQL cannot answer "the last commit
  pushed before X", and `Commit.pushedDate` is gone, so what a repository held
  at a past instant cannot be reconstructed afterwards. Consequences, all in
  `docs/entregas.md`:
  - **A deadline belongs to a `checkpoint`, not to the assignment.** TP2 is
    2A to 2D over one repository. **A checkpoint *is* the entrega**: an
    assignment with no checkpoints has nothing to hand in, which is the state
    of every assignment until a teacher opens entregas. Nothing is autocreated
    and nothing was backfilled.
  - **A deadline closes nothing.** Late submissions are accepted and read as
    `Tarde`; what closes entregas is the assignment going Inactive, which is
    the lever that already existed. That is also the original's semantics.
  - **`submissions` is append-only**, so a late re-submission cannot overwrite
    the one that was on time. The current one is the last row; confirming the
    same SHA twice is a no-op.
  - **No submission cap, but a cooldown per (repo, checkpoint).** Nothing here
    costs compute the way an autograder does, so a cap only strands a student
    at 23:50 — but the installation's GitHub rate limit is shared with every
    teacher's dashboard, and the SHA dedupe does not stop a script that commits
    before each confirmation.
  - **A group assignment hands in the same way, over the team's repository.**
    Any member confirms for the whole team, with the AI declaration written
    in the team's name, and the last confirmation is the current one.
    `checkpoints`, `submissions` and `submission_exemptions` carry one foreign
    key per kind — the original's polymorphic `deadlines` — so justifications,
    devoluciones and the grading worker serve both kinds unchanged. Until a
    group assignment opens its first entrega, its dashboard keeps the
    commit-based "Entregado".
- **Feedback is a devolución stored here, not a feedback pull request.** The
  live site's "Enable feedback pull requests" opens a "Feedback" PR in every
  repository for line comments; this is the general comment on one
  submission instead, released with the same "Publicar" as the automated
  grading. Line comments stay on the commit in GitHub. See "Devolución al
  alumno" in `docs/entregas.md`.
- **Group assignments do not use GitHub Teams.** The original gives every group
  a GitHub team and grants the team push access to the repository, which forces
  every student into the organization as a member. Here each member is an
  outside collaborator of the team's repository, the same mechanism the
  individual assignments already use. The original itself explains why its
  design is not worth copying, in `app/models/assignment_repo.rb:45`: it used
  one-person teams for individual assignments too, until "the new organization
  permissions came out […] we were able to move these students over to being an
  outside collaborator" — it migrated that path and left the group one behind.
  Teams also drag along an organization invitation the student has to accept and
  an `admin:org` scope on a student's token
  (`config/initializers/scopes.rb:6`). Consequences, all deliberate:
  - `repo_accesses` + `groups_repo_accesses` collapse into `groups_users`, and
    `groups.github_team_id` does not exist.
  - Access is granted **per member, by that member's own request**: the first
    one to arrive builds the repository, and everyone else picks up their own
    collaborator invitation on the setup screen, so nobody gets an email to
    click. See `docs/creacion-de-repos.md`.
  - Moving a student between teams has to reconcile collaborators by hand
    (`moveMember` in `lib/data/groups.ts`), where the original just moved the
    team membership.
- **The teacher's team screen works.** In the original, `groupings#show`
  advertises drag and drop, but `team-management.js:28` only updates the counter
  in the DOM and never posts; `groups#add_membership` and `#remove_membership`
  exist and nothing calls them, behind a Flipper feature nobody outside GitHub
  had. Without GitHub teams there is no by-hand fix in the org, so this screen
  is the only way to correct a student who joined the wrong team.
- **A team name is unique per classroom**, where the original scopes it to the
  grouping. Several classrooms share one GitHub organization, so this is the
  scope a student can be told about.
- **An assignment slug is unique across the whole GitHub organization**, not
  just the classroom, and across both kinds of assignment. The slug is a
  repository prefix and repository names belong to the org, which hosts one
  classroom per term — see `lib/data/assignment-fields.ts`.
- **Deleting an assignment does not delete the students' repositories.** The
  original's `#destroy` sets `deleted_at` and enqueues `DestroyResourceJob`;
  `assignment_repos` is `dependent: :destroy` and each row carries a
  `before_destroy` that deletes the repository from GitHub
  (`app/models/concerns/assignment_repoable.rb:10`). Its own modal said so —
  "this will also delete N participant repository under the X organization" —
  and the live site still behaves that way. Here it is the soft delete and
  nothing else: for a cátedra the repository *is* the submission and the
  evidence of the grading, and one click taking a hundred of them is a worse
  failure than leaving repositories behind. The partial unique indexes are
  already `where deleted_at is null`, so the title and the prefix are freed by
  that alone, and every read the student reaches inner-joins on the same
  condition, so the invitation link 404s with no extra work.
- **Only allowlisted GitHub organizations can create classrooms.** The
  original had no equivalent and could not: it was GitHub's public service,
  where `Organization::Creator#ensure_users_are_authorized!` and
  `organizations_controller.rb:131` only ever ask "are you an admin of this
  org". This is a single-cátedra deployment on the cátedra's own Supabase, and
  the GitHub App has to stay **public** — a private App only installs on the
  account that owns it, and it lives in a separate account so the org of the
  materia can install it — so without this a stranger installs the App on their
  own org and creates classrooms in our database. `GITHUB_ALLOWED_ORG_IDS`
  holds the org `github_id`s, ids and never logins (DA-2), and it is
  **required**: a deploy that forgets it refuses to create rather than opening
  the door. The boundary is `isAllowedOrganization` inside `createClassroom` —
  the only path that creates one. `/classrooms/new` still lists **every**
  organization the App is installed on and greys out the ones it would refuse,
  with the reason as the tooltip: that is what the original does with the ones
  the teacher is not an owner of (`_disabled_organization_select.html.erb`),
  and a card the teacher can see and understand beats one that is silently
  missing. The allowlist reason wins over "not an owner" when both apply,
  being the one the teacher cannot fix in GitHub.
  The control cannot live on login: students must be able to sign in without
  belonging to any org. Reading is unaffected — the data layer already filters
  by `organizations_users`, and classrooms already created keep working.
  `users.site_admin` exists in the schema, unused, if a master key is ever
  wanted.
- **A teaching assistant is a role of this app, not an owner of the org.** In
  the original, "TAs and Admins" is `organizations_users` with no role column:
  being one means being an owner of the GitHub organization
  (`GitHubOrganization#admin?`), which makes you admin of every repository.
  Teachers still are exactly that, and are listed read-only on the
  "Docentes" tab (`settings/invitations`). TAs are loaded by GitHub account —
  no link — into `teaching_assistants`, allocated per assignment to padrones
  or teams (only teams have the controls for now), and read only those
  rows: the dashboards, the entrega detail and the devolución — which a teacher has to approve before the student reads
  it, published entrega or not. They do not justify, extend, publish, link accounts, edit,
  export or see the roster, and never through an API key. Every reader they
  reach opts in with `{ allowAssistant: true }`; everything else stays
  teacher-only without knowing TAs exist. A teacher may also be loaded as a
  TA, only so the allocation menu offers them teams: the teacher role wins,
  so they keep reading everything and get no collaborator access. See
  `docs/teaching-assistants.md`.
  On GitHub a TA reads their teams' repositories as an outside collaborator
  with `pull`, granted when they open the group dashboard — the accept needs
  their token — and revoked when a teacher deallocates or removes them
  (`lib/data/assistant-repo-access.ts`).
- **Editing propagates nothing to the repositories already created**, not even
  the visibility. `Assignment::Editor#update_attribute_for_all_assignment_repos`
  has a single `when "public_repo"` that enqueues
  `AssignmentRepositoryVisibilityJob`; with no queue that would be one GitHub
  call per student inside the teacher's request, against a 60 s function
  ceiling. Every edit screen says so next to the field it applies to.

## Rules

- **No database query outside `lib/data/`.** Every function there takes the
  session and filters by user. There is no RLS; this layer is the authorization
  boundary.
- **No SQL functions or triggers.** Business rules live in TypeScript, in
  `lib/data/`. The database holds tables, foreign keys, unique indexes and
  CHECKs on a single row, nothing that runs code.
- **GitHub is the source of truth for org and repo metadata.** The database
  stores ids and relationships. Names, avatars, URLs and visibility are read
  from the API at render time. Never key anything on a repo or org name — those
  get renamed, ids do not.
- **Code comments in English. User-facing text in Spanish.**
- When an entity can vanish from GitHub, return `null` and let the UI show it
  as unreachable — the original's `NullGitHubRepository` pattern.
- **The student's repository is created in a request their own browser makes**,
  not in a queue. Before adding a worker, a cron or Inngest, read
  `docs/creacion-de-repos.md`: it records the measurements, GitHub's secondary
  rate limits, why a queue is not needed at this size, and the exact condition
  that would make it needed.
- **Entregas and deadlines follow `docs/entregas.md`**, which records why the
  student declares the SHA instead of a job freezing it, what a checkpoint is,
  and why late submissions are accepted rather than refused.
- **Editing and deleting assignments follow
  `docs/edicion-y-borrado-de-assignments.md`**, which records why closing
  submissions belongs in the edit screen and not in a toggle, and what must
  *not* propagate to existing repositories.
- **Teaching assistants follow `docs/teaching-assistants.md`**, which records
  why a TA is a role of this app and not an org owner, and why it lives in its
  own table instead of a role column on `organizations_users`. A reader a TA
  may reach takes `{ allowAssistant: true }` and narrows to their rows with
  `lib/data/staff.ts`; one that does not take it stays teacher-only.
- **Every route a script reaches with an API key is in `docs/openapi.json`.**
  The route tests wrap their handlers in `checkedRoute`
  (`test/helpers/openapi.ts`), so a response whose status, schema or CSV
  columns drift from the spec fails its own test, and `test/openapi.test.ts`
  fails when a route that authenticates a key is missing from it. Change the
  spec in the same commit as the route.
- **Importing an export of the live GitHub Classroom follows
  `docs/importar-el-export-de-github-classroom.md`**. The export is a dump of
  the public Classroom API, so what it cannot answer — the App installation,
  the teachers, the GitHub user ids, the roster, the team names, the long
  invitation key — is what that document is about. `lib/data/import.ts` is the
  one function in that directory with no session: read the header before
  copying its shape for anything that serves a request.

## Tests

`npm test` (vitest). Tests run against a real Postgres in-process (PGlite) with
the generated migration applied, so unique indexes and transaction rollbacks are
exercised for real rather than against a mocked query builder.

When porting a feature, port its spec too: the original's `spec/models/` cases
are reusable almost verbatim and encode behaviour that is easy to miss. Cite the
original spec name in a comment.

## Commands

| | |
|---|---|
| `npm run dev` | dev server |
| `npm test` | test suite |
| `npm run build` | production build |
| `npm run db:generate` | generate a migration after editing `db/schema.ts` |
| `npm run db:migrate` | apply migrations |
| `npm run import:classroom -- <dir> --dry-run` | read an export of GitHub Classroom without writing |

Credentials live in `.env.local`; `.env.example` lists what is needed and the
README explains how to create the GitHub App.
