import 'server-only'

import { type SQL, and, desc, eq, exists, inArray, isNull, not, or, sql } from 'drizzle-orm'
import { alias } from 'drizzle-orm/pg-core'
import type { Session } from 'next-auth'

import {
  assignmentInvitations,
  assignmentRepos,
  assignments,
  checkpoints,
  gradingRuns,
  groupAssignmentInvitations,
  groupAssignmentRepos,
  groupAssignments,
  groups,
  groupsUsers,
  lateSubmissionJustifications,
  organizations,
  submissionExemptions,
  submissionFeedbackApprovals,
  submissionFeedbacks,
  submissions,
  users,
} from '@/db/schema'
import {
  KIND,
  activeExemption,
  findTeachingAssignment,
  repoOwner,
  type AssignmentKind,
  type RepoRef,
} from '@/lib/data/assignment-kind'
import { disabledState } from '@/lib/data/invitations'
import type { StaffAccess } from '@/lib/data/organizations'
import { isUniqueViolation } from '@/lib/data/postgres'
import { findStaffAssignment, visibleRepo } from '@/lib/data/staff'
import { db } from '@/lib/db'
import { isReachableFromDefaultBranch, resolveRepositoryRef } from '@/lib/github/repositories'

/**
 * The student's confirmed submission: they name a ref of their repository and
 * confirm, which freezes a SHA.
 *
 * DA-4: both functions take the session and reach the row through the
 * invitation key **and** the caller's own user id, so one student can never
 * read or write another's submission. On a group assignment the user id goes
 * through `groups_users`: any member of the team reads and confirms the
 * team's entrega, and nobody else does.
 *
 * There is no equivalent in the original, whose `submission_sha` was written
 * by `DeadlineJob` with whatever HEAD the worker found when it woke up. The
 * inversion is deliberate — the student chooses the tree that gets graded —
 * and docs/entregas.md records why it cannot be reconstructed after the fact.
 */

export type ConfirmSubmissionResult =
  | { success: true; sha: string; unchanged: boolean; warning: string | null }
  | { success: false; error: string }

export type SubmissionRow = {
  id: number
  sha: string
  ref: string
  /** Null on submissions confirmed before this field existed */
  aiDeclaration: string | null
  committedAt: Date
  submittedAt: Date
  /**
   * Login of whoever confirmed it; null if the account is gone from GitHub.
   * On a team's repository this is the column that matters: any member
   * confirms for the whole team.
   */
  submittedBy: string | null
  /** `submitted_at` past the deadline. Accepted anyway — it closes nothing */
  late: boolean
  /**
   * The teacher accepted it as on time — see `lateSubmissionJustifications`
   * in db/schema.ts. Only ever true when `late` is. The reason is not here:
   * this row reaches the student, and the reason is teacher-only.
   */
  lateJustified: boolean
}

/** One justification of a late submission, as the teacher reads it */
export type LateJustification = {
  id: number
  reason: string
  /** Login of the teacher who wrote it; null if the account is gone from GitHub */
  createdBy: string | null
  createdAt: Date
  revokedBy: string | null
  /** Null while it is active */
  revokedAt: Date | null
}

/** One saved version of a devolución, as the teacher reads it */
export type FeedbackVersion = {
  id: number
  /** Null when this version removed the devolución */
  body: string | null
  /** Login of the teacher who saved it; null if the account is gone from GitHub */
  createdBy: string | null
  createdAt: Date
  /**
   * A teaching assistant saved it and no teacher approved it yet: the student
   * keeps reading the version before it. See `submissionFeedbackApprovals`.
   */
  pendingApproval: boolean
  /** Who approved a TA's version, once someone did */
  approvedBy: string | null
}

/** The devolución as the student reads it — see `submissionFeedbacks` in db/schema.ts */
export type StudentFeedback = {
  body: string
  author: string | null
  createdAt: Date
  /** The submission it is about */
  sha: string
  /** False when the student re-submitted after it, so it talks about an older SHA */
  current: boolean
}

export type CheckpointPanel = {
  checkpointId: number
  /** "2A". Null is the single unnamed entrega of an assignment with no parts */
  title: string | null
  deadlineAt: Date | null
  /** Read on the server: the screen must not decide "late" off the viewer's clock */
  overdue: boolean
  /** False when the assignment is Inactive/archived, or this entrega itself was closed */
  enabled: boolean
  /**
   * The entrega is closed but the teacher let this repository back in until
   * this date — see `submissionExemptions` in db/schema.ts. Only ever set on a
   * closed entrega: on an open one the exemption changes nothing and is not
   * reported.
   */
  exemptUntil: Date | null
  disabledReason: string | null
  current: SubmissionRow | null
  /** Every confirmation, newest first. The student argues with data, not memory */
  history: SubmissionRow[]
  /**
   * What the student may see of the automated grading of `current`. Null
   * when there is nothing to say: no autograder on this entrega, nothing
   * confirmed, or an open entrega nobody has graded yet.
   */
  grading: StudentGrading | null
  /**
   * The cátedra's devolución, once the entrega is published: the newest one
   * among this entrega's submissions, so a student who re-submits to fix
   * what it says keeps it in sight. Null when unpublished or there is none.
   */
  feedback: StudentFeedback | null
}

export type StudentGradingTest = {
  name: string
  status: string | null
  score: number | null
  maxScore: number | null
  output: string | null
  /** `output` was cut to its last STUDENT_OUTPUT_MAX_CHARS */
  truncated: boolean
}

/**
 * - `pending`: the entrega has an autograder but nothing is visible yet —
 *   not graded, or graded and not published.
 * - `failed`: published, and the only runs are the worker failing. The
 *   student gets Gradescope's "the autograder failed to execute", never the
 *   worker's own output: that failure is not theirs.
 * - `graded`: `score` is null when some test is still hidden, as Gradescope
 *   withholds the total then; `hiddenTests` says how many.
 */
export type StudentGrading =
  | { state: 'pending' }
  | { state: 'failed' }
  | {
      state: 'graded'
      score: number | null
      maxScore: number | null
      output: string | null
      outputTruncated: boolean
      tests: StudentGradingTest[]
      hiddenTests: number
    }

export type CurrentSubmission = {
  id: number
  sha: string
  submittedAt: Date
  /** `submitted_at` past the checkpoint's deadline. Accepted anyway — it closes nothing */
  late: boolean
  /** The active justification of that lateness, if any. Only ever set when `late` is */
  justification: Pick<LateJustification, 'reason' | 'createdBy' | 'createdAt'> | null
  /**
   * What the automated grading made of this SHA: true when every test of its
   * succeeded run passed, false when one did not, null when no run has
   * succeeded yet — the entrega has no autograder, is still open, or the
   * worker has not reached it. See `passedAllTests`.
   */
  passed: boolean | null
  /** It has a devolución, published or not — the ⋯ says "Ver" instead of "Escribir" */
  hasFeedback: boolean
  /** Its current devolución is a TA's waiting for a teacher's approval */
  feedbackPending: boolean
}

export type CheckpointSubmissions = {
  id: number
  /** "2A". Null is the single unnamed entrega of an assignment with no parts */
  title: string | null
  deadlineAt: Date | null
  /** The teacher closed it by hand — what makes "Extender entrega" mean something */
  closed: boolean
  /** Has an `autograderId`: its submissions get a `passed` once graded */
  autograded: boolean
  /** When each repository's active exemption from that close runs out, by GitHub repo id */
  exemptUntil: Map<number, Date>
  /** Keyed by the GitHub repo id — the same key `listRepositorySnapshots` and
   *  `AssignmentAcceptances` use, not the internal `assignment_repos.id` */
  byRepoId: Map<number, CurrentSubmission>
}

export type AssignmentSubmissions = {
  /** Empty when the teacher has not opened entregas at all — nothing to
   *  confirm yet. Ordered by `position`, the same order the edit screen and
   *  the student's own panel use, so the dashboard's tabs read left to right
   *  the same way. */
  checkpoints: CheckpointSubmissions[]
}

/**
 * The current submission of every repository, on every entrega of the
 * assignment, for the teacher dashboard's per-checkpoint tabs.
 *
 * "Current" is the literal latest row by id, late or not — the same reading
 * `findSubmissionPanels` gives the student as `current`. Serves the
 * `distinct on` that `index_submissions_on_repo_and_checkpoint`'s comment
 * anticipates, one distinct group per (repo, checkpoint) instead of per repo.
 *
 * DA-4: verifies the caller teaches this classroom independently
 * (`findTeachingAssignment`), rather than trusting a sibling call in the
 * page's `Promise.all` to have checked.
 */
export async function listAssignmentSubmissions(
  session: Session,
  classroomSlug: string,
  assignmentSlug: string,
  kind: AssignmentKind = 'individual',
  access?: StaffAccess,
): Promise<AssignmentSubmissions | null> {
  const found = await findStaffAssignment(session, classroomSlug, assignmentSlug, kind, access)
  if (!found) return null
  if (!found.assignment) return { checkpoints: [] }

  const assignmentId = found.assignment.id
  const k = KIND[kind]

  const checkpointRows = await db
    .select({
      id: checkpoints.id,
      title: checkpoints.title,
      deadlineAt: checkpoints.deadlineAt,
      closedAt: checkpoints.closedAt,
      autograderId: checkpoints.autograderId,
    })
    .from(checkpoints)
    .where(eq(k.checkpointAssignmentId, assignmentId))
    // `id` breaks a tie on `position` — see the same comment on listCheckpoints
    .orderBy(checkpoints.position, checkpoints.id)

  if (checkpointRows.length === 0) return { checkpoints: [] }

  const checkpointIds = checkpointRows.map((row) => row.id)
  const deadlineById = new Map(checkpointRows.map((row) => [row.id, row.deadlineAt]))

  const rows = await db
    .selectDistinctOn([k.submissionRepoId, submissions.checkpointId], {
      id: submissions.id,
      checkpointId: submissions.checkpointId,
      githubRepoId: k.repos.githubRepoId,
      sha: submissions.sha,
      submittedAt: submissions.submittedAt,
    })
    .from(submissions)
    .innerJoin(k.repos, eq(k.repos.id, k.submissionRepoId))
    // A TA's own rows only: every other one stays on the server
    .where(and(inArray(submissions.checkpointId, checkpointIds), visibleRepo(found, kind)))
    .orderBy(k.submissionRepoId, submissions.checkpointId, desc(submissions.id))

  // Only the current submissions' runs, and only the succeeded ones: a
  // `failed` run is the worker failing, not the student, and says nothing
  // about the tests. The lease never hands out a submission that already has
  // a succeeded run (`isEligible` in lib/data/grading.ts), so there is at
  // most one per submission.
  const runs =
    rows.length === 0
      ? []
      : await db
          .select({ submissionId: gradingRuns.submissionId, tests: gradingRuns.tests })
          .from(gradingRuns)
          .where(
            and(
              inArray(
                gradingRuns.submissionId,
                rows.map((row) => row.id),
              ),
              eq(gradingRuns.status, 'succeeded'),
            ),
          )

  const passedBySubmission = new Map(runs.map((run) => [run.submissionId, passedAllTests(run.tests)]))

  const justifications =
    rows.length === 0
      ? []
      : await db
          .select({
            submissionId: lateSubmissionJustifications.submissionId,
            reason: lateSubmissionJustifications.reason,
            createdBy: users.githubLogin,
            createdAt: lateSubmissionJustifications.createdAt,
          })
          .from(lateSubmissionJustifications)
          .leftJoin(users, eq(users.id, lateSubmissionJustifications.createdByUserId))
          .where(
            and(
              inArray(
                lateSubmissionJustifications.submissionId,
                rows.map((row) => row.id),
              ),
              isNull(lateSubmissionJustifications.revokedAt),
            ),
          )

  const withFeedback = await submissionsWithFeedback(rows.map((row) => row.id))

  const justificationBySubmission = new Map(
    justifications.map(({ submissionId, ...justification }) => [submissionId, justification]),
  )

  const byCheckpoint = new Map<number, Map<number, CurrentSubmission>>(
    checkpointIds.map((id) => [id, new Map()]),
  )

  // A TA sees that a late submission was justified, and not why: the reason
  // can carry the student's personal circumstances, and is a teacher's
  const forRole = <T extends { reason: string; createdBy: string | null }>(
    justification: T | null,
  ): T | null =>
    justification && found.role === 'assistant'
      ? { ...justification, reason: '', createdBy: null }
      : justification

  for (const row of rows) {
    const late = isLate(row.submittedAt, deadlineById.get(row.checkpointId)!)
    byCheckpoint.get(row.checkpointId)!.set(row.githubRepoId, {
      id: row.id,
      sha: row.sha,
      submittedAt: row.submittedAt,
      late,
      // A deadline moved later can leave a justification behind on a
      // submission that is no longer late; it justifies nothing then
      justification: late ? forRole(justificationBySubmission.get(row.id) ?? null) : null,
      passed: passedBySubmission.get(row.id) ?? null,
      hasFeedback: withFeedback.present.has(row.id),
      feedbackPending: withFeedback.pending.has(row.id),
    })
  }

  const exemptions = await db
    .select({
      checkpointId: submissionExemptions.checkpointId,
      githubRepoId: k.repos.githubRepoId,
      expiresAt: submissionExemptions.expiresAt,
    })
    .from(submissionExemptions)
    .innerJoin(k.repos, eq(k.repos.id, k.exemptionRepoId))
    .where(
      and(
        inArray(submissionExemptions.checkpointId, checkpointIds),
        activeExemption(),
        // Like the submissions above: a TA's rows only, or the ids of every
        // extended repository would reach their browser
        visibleRepo(found, kind),
      ),
    )

  const exemptByCheckpoint = new Map<number, Map<number, Date>>(
    checkpointIds.map((id) => [id, new Map()]),
  )
  for (const row of exemptions) {
    exemptByCheckpoint.get(row.checkpointId)!.set(row.githubRepoId, row.expiresAt)
  }

  return {
    checkpoints: checkpointRows.map((row) => ({
      id: row.id,
      title: row.title,
      deadlineAt: row.deadlineAt,
      closed: row.closedAt !== null,
      autograded: row.autograderId !== null,
      exemptUntil: exemptByCheckpoint.get(row.id)!,
      byRepoId: byCheckpoint.get(row.id)!,
    })),
  }
}

/**
 * The live site's "Passing": a student passes when the autograder awarded
 * every point. Here the run's `tests` are Gradescope's `results.json` array,
 * so that reads as every test `passed` — the per-test status the autograder
 * runner (~/fiuba/autograder, cmd/runner) writes, rather than comparing
 * `score` to a maximum the run does not store. A run with no tests passes
 * nothing: a build that broke before any test ran reads as failing.
 */
export function passedAllTests(tests: unknown): boolean {
  if (!Array.isArray(tests) || tests.length === 0) return false
  return tests.every(
    (test) => typeof test === 'object' && test !== null && (test as { status?: unknown }).status === 'passed',
  )
}

/**
 * How long a repository has to wait between confirmations.
 *
 * Not a submission limit — see docs/entregas.md on why there is none. It
 * protects the installation's GitHub rate limit, which is shared by every
 * teacher's dashboard, from a script that commits and confirms in a loop. The
 * SHA dedupe below does not cover that case: each of those confirmations
 * carries a different SHA.
 */
/** The teacher closed this entrega by hand — see checkpoints.closedAt in db/schema.ts */
const CHECKPOINT_CLOSED = 'Esta entrega ya está cerrada.'

const COOLDOWN_MS = 10_000

const MAX_REF_LENGTH = 255

const MAX_AI_DECLARATION_LENGTH = 2000

/**
 * The runner keeps up to 256 KB per test; the student gets the tail, which is
 * where `go test` puts the failure. Measured on TP1: 33 KB the largest, 1 KB on average.
 */
export const STUDENT_OUTPUT_MAX_CHARS = 16_000

/**
 * What the setup screen needs, one panel per entrega — 2A to 2D for TP2, or
 * a list of one for a TP with a single date. Empty means the teacher has not
 * opened entregas at all: nothing to hand in.
 */
export async function findSubmissionPanels(
  session: Session,
  key: string,
  kind: AssignmentKind = 'individual',
): Promise<CheckpointPanel[] | null> {
  const context = await loadContext(session, key, kind)
  if (!context) return null

  const base = disabledState(context.invitationsEnabled, context.archivedAt)

  const panels: CheckpointPanel[] = []
  for (const checkpoint of context.checkpoints) {
    let { enabled, disabledReason } = base

    // A closed entrega is a second, independent reason confirmations are
    // refused — checked after the assignment-level one so an Inactive/archived
    // message still wins if both apply. An exemption lifts this one only.
    const closed = checkpoint.closedAt !== null
    if (enabled && closed && checkpoint.exemptUntil === null) {
      enabled = false
      disabledReason = CHECKPOINT_CLOSED
    }

    const panel: CheckpointPanel = {
      checkpointId: checkpoint.id,
      title: checkpoint.title,
      deadlineAt: checkpoint.deadlineAt,
      overdue: checkpoint.deadlineAt !== null && checkpoint.deadlineAt.getTime() < Date.now(),
      enabled,
      disabledReason,
      // Only when it is what lets them in: an Inactive/archived assignment
      // refuses anyway, and the notice would contradict the disabled form
      exemptUntil: enabled && closed ? checkpoint.exemptUntil : null,
      current: null,
      history: [],
      grading: null,
      feedback: null,
    }

    if (context.repo === null) {
      panels.push(panel)
      continue
    }

    const history = await listSubmissions(context.repo, checkpoint.id, checkpoint.deadlineAt)
    // Append-only: the current submission is the last row, and the serial id
    // is what breaks the tie — `submitted_at` can repeat
    const current = history[0] ?? null

    const grading =
      current && checkpoint.autograderId !== null
        ? studentGradingView(await listGradingRuns(current.id), {
            closed,
            published: checkpoint.resultsPublishedAt !== null,
            deadlinePassed: panel.overdue,
          })
        : null

    // Never read before publishing: an unpublished devolución must not reach
    // the browser, the same line studentGradingView draws for the grading
    const feedback =
      checkpoint.resultsPublishedAt !== null ? await findStudentFeedback(history) : null

    panels.push({ ...panel, current, history, grading, feedback })
  }

  return panels
}

/**
 * One repo's full submission history on one entrega, teacher-facing —
 * fetched on demand when a dashboard row is expanded, not eagerly for the
 * whole cohort. A single repo can carry many confirmations (the cooldown
 * limits the rate, not the count — see docs/entregas.md), which would
 * otherwise inflate every teacher's page load for rows nobody opens.
 *
 * `checkpointId` picks which entrega — the dashboard shows one tab at a
 * time (`listAssignmentSubmissions`), and this mirrors that scoping rather
 * than assuming the assignment's single unnamed checkpoint.
 */
export async function findSubmissionHistory(
  session: Session,
  classroomSlug: string,
  assignmentSlug: string,
  githubRepoId: number,
  checkpointId: number,
  kind: AssignmentKind = 'individual',
  access?: StaffAccess,
): Promise<SubmissionRow[] | null> {
  const found = await findStaffAssignment(session, classroomSlug, assignmentSlug, kind, access)
  if (!found) return null

  const row = found.assignment
    ? await findTeacherRepo(
        found.assignment.id,
        githubRepoId,
        checkpointId,
        kind,
        visibleRepo(found, kind),
      )
    : null

  // No such checkpoint on this assignment, or this repo isn't this
  // assignment's — nothing to show, never "not yours to see" (that
  // classroom check already happened above)
  if (!row) return []

  return listSubmissions({ kind, id: row.repoId }, checkpointId, row.deadlineAt)
}

/**
 * One repository of an assignment the caller teaches, with one of that
 * assignment's checkpoints — the pair a teacher's dashboard row names. Null
 * when either does not belong, never telling which.
 */
async function findTeacherRepo(
  assignmentId: number,
  githubRepoId: number,
  checkpointId: number,
  kind: AssignmentKind,
  /** `visibleRepo`: a TA's own rows only. Every row for a teacher */
  visible: SQL = sql`true`,
) {
  const k = KIND[kind]
  const [row] = await db
    .select({
      repoId: k.repos.id,
      deadlineAt: checkpoints.deadlineAt,
      closedAt: checkpoints.closedAt,
    })
    .from(k.repos)
    .innerJoin(
      checkpoints,
      and(eq(checkpoints.id, checkpointId), eq(k.checkpointAssignmentId, assignmentId)),
    )
    .where(
      and(eq(k.reposAssignmentId, assignmentId), eq(k.repos.githubRepoId, githubRepoId), visible),
    )

  return row ?? null
}

export type GradingRunRow = {
  id: number
  status: 'leased' | 'succeeded' | 'failed'
  leasedAt: Date
  expiresAt: Date
  completedAt: Date | null
  score: number | null
  output: string | null
  tests: unknown
}

export type SubmissionDetail = {
  /** The assignment it belongs to, for the page's breadcrumb */
  assignment: { title: string; slug: string }
  /** The team's name on a group assignment; null on an individual one */
  team: string | null
  submission: SubmissionRow
  /** Login of whoever confirmed it; null if the account is gone from GitHub */
  submittedBy: string | null
  entrega: {
    /** "2A". Null is the single unnamed entrega of an assignment with no parts */
    title: string | null
    /** "Publicar" is set: the student reads the devolución as soon as it is saved */
    resultsPublished: boolean
  }
  /** The repository's current submission on this entrega, when it is not this one */
  newer: { id: number; sha: string; submittedAt: Date } | null
  gradingRuns: GradingRunRow[]
  /** Every justification of its lateness, newest first, revoked ones included */
  justifications: LateJustification[]
  /** Every saved version of its devolución, newest first: the first is the current one */
  feedback: FeedbackVersion[]
  /** A TA's page leaves out what only a teacher can do: justify, extend, publish */
  role: 'teacher' | 'assistant'
}

/**
 * One submission, teacher-facing, with every grading_runs attempt against
 * it — the two facts a docente cannot see anywhere else: the AI declaration
 * and the automated grading result. See worker-corrector-plan.
 *
 * Unlike `findSubmissionHistory`, the join here does not restrict to the
 * single unnamed checkpoint: `submissions.id` already pins the row, so there
 * is nothing to disambiguate.
 */
export async function findSubmissionDetail(
  session: Session,
  classroomSlug: string,
  assignmentSlug: string,
  githubRepoId: number,
  submissionId: number,
  kind: AssignmentKind = 'individual',
  access?: StaffAccess,
): Promise<SubmissionDetail | null> {
  const found = await findStaffAssignment(session, classroomSlug, assignmentSlug, kind, access)
  if (!found?.assignment) return null

  const row = await findTeacherSubmission(
    found.assignment.id,
    githubRepoId,
    submissionId,
    kind,
    visibleRepo(found, kind),
  )
  // Not this classroom's, not this assignment's repo, or not this
  // submission's id — never distinguished from each other, same stance as
  // findSubmissionHistory's "nothing to show" above
  if (!row) return null

  const runs = await db
    .select({
      id: gradingRuns.id,
      status: gradingRuns.status,
      leasedAt: gradingRuns.leasedAt,
      expiresAt: gradingRuns.expiresAt,
      completedAt: gradingRuns.completedAt,
      score: gradingRuns.score,
      output: gradingRuns.output,
      tests: gradingRuns.tests,
    })
    .from(gradingRuns)
    .where(eq(gradingRuns.submissionId, row.id))
    .orderBy(desc(gradingRuns.id))

  const creator = alias(users, 'creator')
  const revoker = alias(users, 'revoker')
  const justifications = await db
    .select({
      id: lateSubmissionJustifications.id,
      reason: lateSubmissionJustifications.reason,
      createdBy: creator.githubLogin,
      createdAt: lateSubmissionJustifications.createdAt,
      revokedBy: revoker.githubLogin,
      revokedAt: lateSubmissionJustifications.revokedAt,
    })
    .from(lateSubmissionJustifications)
    .leftJoin(creator, eq(creator.id, lateSubmissionJustifications.createdByUserId))
    .leftJoin(revoker, eq(revoker.id, lateSubmissionJustifications.revokedByUserId))
    .where(eq(lateSubmissionJustifications.submissionId, row.id))
    .orderBy(desc(lateSubmissionJustifications.id))

  const approver = alias(users, 'approver')
  const feedback = (
    await db
      .select({
        id: submissionFeedbacks.id,
        body: submissionFeedbacks.body,
        createdBy: users.githubLogin,
        createdAt: submissionFeedbacks.createdAt,
        needsApproval: submissionFeedbacks.needsApproval,
        approvalId: submissionFeedbackApprovals.id,
        approvedBy: approver.githubLogin,
      })
      .from(submissionFeedbacks)
      .leftJoin(users, eq(users.id, submissionFeedbacks.createdByUserId))
      .leftJoin(
        submissionFeedbackApprovals,
        eq(submissionFeedbackApprovals.feedbackId, submissionFeedbacks.id),
      )
      .leftJoin(approver, eq(approver.id, submissionFeedbackApprovals.approvedByUserId))
      .where(eq(submissionFeedbacks.submissionId, row.id))
      .orderBy(desc(submissionFeedbacks.id))
  ).map(
    ({ needsApproval, approvalId, ...version }): FeedbackVersion => ({
      ...version,
      pendingApproval: needsApproval && approvalId === null,
    }),
  )

  // Append-only: the current submission is the last row by id
  const [latest] = await db
    .select({ id: submissions.id, sha: submissions.sha, submittedAt: submissions.submittedAt })
    .from(submissions)
    .where(
      and(eq(KIND[kind].submissionRepoId, row.repoId), eq(submissions.checkpointId, row.checkpointId)),
    )
    .orderBy(desc(submissions.id))
    .limit(1)

  const late = isLate(row.submittedAt, row.deadlineAt)

  return {
    assignment: { title: found.assignment.title, slug: found.assignment.slug },
    team: row.team,
    submission: {
      id: row.id,
      sha: row.sha,
      ref: row.ref,
      aiDeclaration: row.aiDeclaration,
      committedAt: row.committedAt,
      submittedAt: row.submittedAt,
      submittedBy: row.submittedBy,
      late,
      lateJustified: late && justifications.some((justification) => justification.revokedAt === null),
    },
    role: found.role,
    submittedBy: row.submittedBy,
    entrega: { title: row.checkpointTitle, resultsPublished: row.resultsPublishedAt !== null },
    newer: latest && latest.id !== row.id ? latest : null,
    gradingRuns: runs,
    // A TA reads whether it is justified (`lateJustified` above) and not the
    // reasons, which can carry the student's personal circumstances
    justifications: found.role === 'assistant' ? [] : justifications,
    feedback,
  }
}

/**
 * One submission of an assignment the caller teaches, reached the way a
 * teacher's URL names it: assignment, GitHub repo id, submission id. Null for
 * any mismatch, never telling them apart.
 */
async function findTeacherSubmission(
  assignmentId: number,
  githubRepoId: number,
  submissionId: number,
  kind: AssignmentKind,
  /** `visibleRepo`: a TA's own rows only. Every row for a teacher */
  visible: SQL = sql`true`,
) {
  const k = KIND[kind]
  const [row] = await db
    .select({
      id: submissions.id,
      sha: submissions.sha,
      ref: submissions.ref,
      aiDeclaration: submissions.aiDeclaration,
      committedAt: submissions.committedAt,
      submittedAt: submissions.submittedAt,
      submittedBy: users.githubLogin,
      repoId: k.repos.id,
      // Left-joined on the team of a group repository; an individual one has none
      team: groups.title,
      checkpointId: submissions.checkpointId,
      checkpointTitle: checkpoints.title,
      deadlineAt: checkpoints.deadlineAt,
      resultsPublishedAt: checkpoints.resultsPublishedAt,
    })
    .from(submissions)
    .leftJoin(users, eq(users.id, submissions.submittedByUserId))
    .innerJoin(k.repos, eq(k.repos.id, k.submissionRepoId))
    // `group_assignment_repos` is only in the FROM on a group assignment
    .leftJoin(groups, kind === 'group' ? eq(groups.id, groupAssignmentRepos.groupId) : sql`false`)
    .innerJoin(checkpoints, eq(checkpoints.id, submissions.checkpointId))
    .where(
      and(
        eq(k.reposAssignmentId, assignmentId),
        eq(k.repos.githubRepoId, githubRepoId),
        eq(submissions.id, submissionId),
        visible,
      ),
    )

  return row ?? null
}

export function isLate(submittedAt: Date, deadlineAt: Date | null): boolean {
  return deadlineAt !== null && submittedAt.getTime() > deadlineAt.getTime()
}

export type LateJustificationResult = { success: true } | { success: false; error: string }

const MAX_JUSTIFICATION_LENGTH = 2000

const ARCHIVED_CLASSROOM = 'No se pueden modificar trabajos prácticos en un classroom archivado.'

/**
 * "Justificar entrega tardía": the teacher accepts one late submission as on
 * time and writes down why. See `lateSubmissionJustifications` in db/schema.ts.
 *
 * Any late submission of the repository can be justified, not only the
 * current one — the detail page reaches older ones too. Allowed on a closed
 * entrega and an Inactive assignment, which is when it usually happens; only
 * an archived classroom refuses, like every other writer.
 */
export async function justifyLateSubmission(
  session: Session,
  classroomSlug: string,
  assignmentSlug: string,
  githubRepoId: number,
  submissionId: number,
  reason: string,
  kind: AssignmentKind = 'individual',
): Promise<LateJustificationResult | null> {
  const trimmed = reason.trim()

  if (trimmed.length === 0) {
    return { success: false, error: 'Escribí el motivo de la justificación.' }
  }

  if (trimmed.length > MAX_JUSTIFICATION_LENGTH) {
    return { success: false, error: 'Ese motivo es demasiado largo.' }
  }

  const found = await findTeachingAssignment(session, classroomSlug, assignmentSlug, kind)
  if (!found) return null

  if (found.classroom.archivedAt) return { success: false, error: ARCHIVED_CLASSROOM }

  const row = found.assignment
    ? await findTeacherSubmission(found.assignment.id, githubRepoId, submissionId, kind)
    : null
  if (!row) return { success: false, error: 'No encontramos esa entrega.' }

  if (!isLate(row.submittedAt, row.deadlineAt)) {
    return { success: false, error: 'Esa entrega no es tardía, no hace falta justificarla.' }
  }

  try {
    await db.insert(lateSubmissionJustifications).values({
      submissionId: row.id,
      reason: trimmed,
      createdByUserId: Number(session.user.id),
    })
  } catch (error) {
    // Two teachers, or a double click: the partial unique index keeps one
    // active justification, and the first reason written is the one that stays
    if (isUniqueViolation(error)) {
      return { success: false, error: 'Esa entrega ya está justificada.' }
    }
    throw error
  }

  return { success: true }
}

/**
 * "Quitar justificación". Sets `revoked_at` instead of deleting, so the
 * reason stays readable on the detail page. Revoking what is not justified is
 * a no-op, not an error: the double click lands here.
 */
export async function revokeLateSubmissionJustification(
  session: Session,
  classroomSlug: string,
  assignmentSlug: string,
  githubRepoId: number,
  submissionId: number,
  kind: AssignmentKind = 'individual',
): Promise<LateJustificationResult | null> {
  const found = await findTeachingAssignment(session, classroomSlug, assignmentSlug, kind)
  if (!found) return null

  if (found.classroom.archivedAt) return { success: false, error: ARCHIVED_CLASSROOM }

  const row = found.assignment
    ? await findTeacherSubmission(found.assignment.id, githubRepoId, submissionId, kind)
    : null
  if (!row) return { success: false, error: 'No encontramos esa entrega.' }

  await db
    .update(lateSubmissionJustifications)
    .set({ revokedAt: new Date(), revokedByUserId: Number(session.user.id) })
    .where(
      and(
        eq(lateSubmissionJustifications.submissionId, row.id),
        isNull(lateSubmissionJustifications.revokedAt),
      ),
    )

  return { success: true }
}

export type SubmissionFeedbackResult = { success: true } | { success: false; error: string }

export const MAX_FEEDBACK_LENGTH = 10_000

const FEEDBACK_CONFLICT =
  'Otro docente cambió esta devolución mientras escribías. Revisá lo que guardó: si guardás de ' +
  'nuevo, lo reemplazás.'

/**
 * "Guardar devolución": inserts a new version of the submission's devolución,
 * never an UPDATE — see `submissionFeedbacks` in db/schema.ts. A blank body
 * removes it, which is a version too.
 *
 * `basedOnId` is the version the teacher was editing, null if there was
 * none. If another teacher saved in the meantime the save is refused rather
 * than silently replacing theirs; the unique indexes on `replaces_id` make
 * that hold for two saves landing at once. Saving what is already current is
 * a no-op, which is what a double click lands on.
 *
 * Allowed on a closed entrega and an Inactive assignment, which is when a
 * devolución gets written; only an archived classroom refuses.
 */
export async function saveSubmissionFeedback(
  session: Session,
  classroomSlug: string,
  assignmentSlug: string,
  githubRepoId: number,
  submissionId: number,
  body: string,
  basedOnId: number | null,
  kind: AssignmentKind = 'individual',
  access?: StaffAccess,
): Promise<SubmissionFeedbackResult | null> {
  // A browser posts a textarea's line breaks as CRLF
  const trimmed = body.replace(/\r\n?/g, '\n').trim()

  if (trimmed.length > MAX_FEEDBACK_LENGTH) {
    return { success: false, error: 'Esa devolución es demasiado larga.' }
  }

  const found = await findStaffAssignment(session, classroomSlug, assignmentSlug, kind, access)
  if (!found) return null

  if (found.classroom.archivedAt) return { success: false, error: ARCHIVED_CLASSROOM }

  const row = found.assignment
    ? await findTeacherSubmission(
        found.assignment.id,
        githubRepoId,
        submissionId,
        kind,
        visibleRepo(found, kind),
      )
    : null
  if (!row) return { success: false, error: 'No encontramos esa entrega.' }

  const [latest] = await db
    .select({ id: submissionFeedbacks.id, body: submissionFeedbacks.body })
    .from(submissionFeedbacks)
    .where(eq(submissionFeedbacks.submissionId, row.id))
    .orderBy(desc(submissionFeedbacks.id))
    .limit(1)

  const next = trimmed === '' ? null : trimmed
  if ((latest?.body ?? null) === next) return { success: true }

  if ((latest?.id ?? null) !== basedOnId) return { success: false, error: FEEDBACK_CONFLICT }

  try {
    await db.insert(submissionFeedbacks).values({
      submissionId: row.id,
      body: next,
      replacesId: basedOnId,
      createdByUserId: Number(session.user.id),
      // A TA's devolución reaches the student only once a teacher approves it
      needsApproval: found.role === 'assistant',
    })
  } catch (error) {
    if (isUniqueViolation(error)) return { success: false, error: FEEDBACK_CONFLICT }
    throw error
  }

  return { success: true }
}

export type FeedbackApprovalResult = { success: true } | { success: false; error: string }

/**
 * "Aprobar": a teacher lets the student read the devolución version a
 * teaching assistant saved — see `submissionFeedbackApprovals`. Teacher-only:
 * no `StaffAccess` opt-in, so a TA cannot approve their own.
 *
 * Only the current version: approving one that was replaced since would
 * approve text the teacher is no longer looking at, so it is refused the way
 * a save over somebody else's is. Approving twice is a no-op.
 */
export async function approveSubmissionFeedback(
  session: Session,
  classroomSlug: string,
  assignmentSlug: string,
  githubRepoId: number,
  submissionId: number,
  feedbackId: number,
  kind: AssignmentKind = 'individual',
): Promise<FeedbackApprovalResult | null> {
  const found = await findStaffAssignment(session, classroomSlug, assignmentSlug, kind)
  if (!found) return null

  if (found.classroom.archivedAt) return { success: false, error: ARCHIVED_CLASSROOM }

  const row = found.assignment
    ? await findTeacherSubmission(found.assignment.id, githubRepoId, submissionId, kind)
    : null
  if (!row) return { success: false, error: 'No encontramos esa entrega.' }

  const [latest] = await db
    .select({ id: submissionFeedbacks.id, needsApproval: submissionFeedbacks.needsApproval })
    .from(submissionFeedbacks)
    .where(eq(submissionFeedbacks.submissionId, row.id))
    .orderBy(desc(submissionFeedbacks.id))
    .limit(1)

  if (latest?.id !== feedbackId) {
    return {
      success: false,
      error: 'La devolución cambió mientras la leías. Revisá la versión nueva antes de aprobarla.',
    }
  }
  if (!latest.needsApproval) return { success: true }

  await db
    .insert(submissionFeedbackApprovals)
    .values({ feedbackId, approvedByUserId: Number(session.user.id) })
    .onConflictDoNothing()

  return { success: true }
}

/**
 * Of these submissions, the ones whose devolución is there now — not removed —
 * and the ones whose latest version is a TA's waiting for approval.
 */
export async function submissionsWithFeedback(
  submissionIds: number[],
): Promise<{ present: Set<number>; pending: Set<number> }> {
  if (submissionIds.length === 0) return { present: new Set(), pending: new Set() }

  const rows = await db
    .selectDistinctOn([submissionFeedbacks.submissionId], {
      submissionId: submissionFeedbacks.submissionId,
      body: submissionFeedbacks.body,
      pending: sql<boolean>`(${not(feedbackApproved())})`,
    })
    .from(submissionFeedbacks)
    .where(inArray(submissionFeedbacks.submissionId, submissionIds))
    .orderBy(submissionFeedbacks.submissionId, desc(submissionFeedbacks.id))

  return {
    present: new Set(rows.filter((row) => row.body !== null).map((row) => row.submissionId)),
    pending: new Set(rows.filter((row) => row.pending).map((row) => row.submissionId)),
  }
}

/**
 * Whether the `submission_feedbacks` row of the current query is one a
 * student may read: a teacher's, or a TA's a teacher approved. Publishing is
 * the other half, checked by the caller.
 */
function feedbackApproved(): SQL {
  return or(
    not(submissionFeedbacks.needsApproval),
    exists(
      db
        .select({ one: submissionFeedbackApprovals.id })
        .from(submissionFeedbackApprovals)
        .where(eq(submissionFeedbackApprovals.feedbackId, submissionFeedbacks.id)),
    ),
  )!
}

/**
 * The devolución the student reads on one entrega: the newest submission
 * whose devolución is there now. Not only the current submission's — a
 * student who re-submits to fix what the devolución says keeps it in sight,
 * marked as being about the older SHA. The caller has checked it is published.
 */
async function findStudentFeedback(history: SubmissionRow[]): Promise<StudentFeedback | null> {
  if (history.length === 0) return null

  const rows = await db
    .selectDistinctOn([submissionFeedbacks.submissionId], {
      submissionId: submissionFeedbacks.submissionId,
      body: submissionFeedbacks.body,
      author: users.githubLogin,
      createdAt: submissionFeedbacks.createdAt,
    })
    .from(submissionFeedbacks)
    .leftJoin(users, eq(users.id, submissionFeedbacks.createdByUserId))
    .where(
      and(
        inArray(
          submissionFeedbacks.submissionId,
          history.map((row) => row.id),
        ),
        // A TA's version waits for a teacher: until then the student reads
        // the version before it, which is the newest one that qualifies
        feedbackApproved(),
      ),
    )
    .orderBy(submissionFeedbacks.submissionId, desc(submissionFeedbacks.id))

  const bySubmission = new Map(rows.map((row) => [row.submissionId, row]))

  // `history` is newest first
  for (const [index, submission] of history.entries()) {
    const feedback = bySubmission.get(submission.id)
    if (!feedback || feedback.body === null) continue

    return {
      body: feedback.body,
      author: feedback.author,
      createdAt: feedback.createdAt,
      sha: submission.sha,
      current: index === 0,
    }
  }

  return null
}

export type SubmissionExemptionResult = { success: true } | { success: false; error: string }

/**
 * The longest an extension may run. Without a cap a mistyped year (2027 for
 * 2026) is the open-ended extension the end date exists to prevent — see
 * `submissionExemptions` in db/schema.ts.
 */
export const MAX_EXEMPTION_DAYS = 60
const MAX_EXEMPTION_MS = MAX_EXEMPTION_DAYS * 24 * 60 * 60 * 1000

/**
 * Lets one repository back into a closed entrega until `until`, or takes
 * that back early when `until` is null — the live site's "Extend …'s
 * assignment deadline" / "Revoke …'s deadline extension", with the end date
 * the live one does not have. See `submissionExemptions` in db/schema.ts.
 *
 * Refused on an open entrega: there is nothing to exempt from, and an
 * exemption lying in wait would silently outlive the next close.
 *
 * Over an active extension it only moves the end date, keeping who granted it
 * and when. `changeOnly` is "Cambiar fecha": it refuses instead of granting a
 * new extension when the one on the teacher's screen already ran out or was
 * revoked, which would re-open a submission that may be graded by now.
 */
export async function setSubmissionExemption(
  session: Session,
  classroomSlug: string,
  assignmentSlug: string,
  checkpointId: number,
  githubRepoId: number,
  until: Date | null,
  kind: AssignmentKind = 'individual',
  options: { changeOnly?: boolean } = {},
): Promise<SubmissionExemptionResult | null> {
  const found = await findTeachingAssignment(session, classroomSlug, assignmentSlug, kind)
  if (!found) return null

  if (found.classroom.archivedAt) return { success: false, error: ARCHIVED_CLASSROOM }

  const row = found.assignment
    ? await findTeacherRepo(found.assignment.id, githubRepoId, checkpointId, kind)
    : null
  const k = KIND[kind]

  if (!row) return { success: false, error: 'No encontramos esa entrega.' }

  if (until !== null && row.closedAt === null) {
    return { success: false, error: 'La entrega está abierta, no hace falta extenderla.' }
  }

  // One already past would be an extension that lets nobody in
  if (until !== null && until.getTime() <= Date.now()) {
    return { success: false, error: 'La extensión tiene que terminar en el futuro.' }
  }

  if (until !== null && until.getTime() > Date.now() + MAX_EXEMPTION_MS) {
    return {
      success: false,
      error: `La extensión puede durar como mucho ${MAX_EXEMPTION_DAYS} días.`,
    }
  }

  const sameRepo = and(
    eq(submissionExemptions.checkpointId, checkpointId),
    eq(k.exemptionRepoId, row.repoId),
  )

  if (until !== null) {
    const [active] = await db
      .select({ id: submissionExemptions.id })
      .from(submissionExemptions)
      .where(and(sameRepo, activeExemption()))

    if (active) {
      await db
        .update(submissionExemptions)
        .set({ expiresAt: until })
        .where(eq(submissionExemptions.id, active.id))
      return { success: true }
    }

    if (options.changeOnly) {
      return {
        success: false,
        error: 'Esa extensión ya terminó o la revocaron. Recargá la página para ver cómo quedó.',
      }
    }

    await db
      .insert(submissionExemptions)
      .values({
        checkpointId,
        ...repoOwner({ kind, id: row.repoId }),
        createdByUserId: Number(session.user.id),
        expiresAt: until,
      })
      .onConflictDoUpdate({
        target: [submissionExemptions.checkpointId, k.exemptionRepoId],
        set: {
          revokedAt: null,
          expiresAt: until,
          createdByUserId: Number(session.user.id),
          createdAt: new Date(),
        },
      })
  } else {
    // Revoking an exemption that does not exist, or already expired, is a
    // no-op, not an error: the double click on "Revocar" lands here
    await db
      .update(submissionExemptions)
      .set({ revokedAt: new Date() })
      .where(and(sameRepo, activeExemption()))
  }

  return { success: true }
}

/**
 * The student confirms a ref as their submission.
 *
 * The deadline is deliberately **not** a rejection: late submissions are
 * accepted and read as `Tarde`. What closes entregas is the assignment going
 * Inactive, or this entrega's own checkpoint being closed by hand — the two
 * levers the teacher has, checked here as `disabledState` and `closedAt`.
 */
export async function confirmSubmission(
  session: Session,
  key: string,
  checkpointId: number,
  ref: string,
  aiDeclaration: string,
  kind: AssignmentKind = 'individual',
): Promise<ConfirmSubmissionResult> {
  const trimmed = ref.trim()

  if (trimmed.length === 0) {
    return { success: false, error: 'Escribí una rama, un tag o un commit de tu repositorio.' }
  }

  if (trimmed.length > MAX_REF_LENGTH) {
    return { success: false, error: 'Ese ref es demasiado largo.' }
  }

  const trimmedDeclaration = aiDeclaration.trim()

  if (trimmedDeclaration.length === 0) {
    return {
      success: false,
      error: 'Contá si usaste herramientas de IA para este trabajo práctico, aunque no hayas usado ninguna.',
    }
  }

  if (trimmedDeclaration.length > MAX_AI_DECLARATION_LENGTH) {
    return { success: false, error: 'Esa declaración es demasiado larga.' }
  }

  const context = await loadContext(session, key, kind)
  if (!context) return { success: false, error: 'No encontramos ese trabajo práctico.' }

  const { enabled, disabledReason } = disabledState(context.invitationsEnabled, context.archivedAt)
  if (!enabled) return { success: false, error: disabledReason! }

  if (context.checkpoints.length === 0) {
    return { success: false, error: 'El docente todavía no habilitó las entregas.' }
  }

  const checkpoint = context.checkpoints.find((row) => row.id === checkpointId)
  if (!checkpoint) {
    return { success: false, error: 'No encontramos esa entrega.' }
  }

  if (checkpoint.closedAt !== null && checkpoint.exemptUntil === null) {
    return { success: false, error: CHECKPOINT_CLOSED }
  }

  const { repo, githubRepoId } = context
  if (repo === null || githubRepoId === null) {
    return {
      success: false,
      error:
        kind === 'group'
          ? 'Tu equipo todavía no tiene un repositorio para este trabajo práctico.'
          : 'Todavía no tenés un repositorio para este trabajo práctico.',
    }
  }

  const [last] = await db
    .select({
      sha: submissions.sha,
      aiDeclaration: submissions.aiDeclaration,
      submittedAt: submissions.submittedAt,
    })
    .from(submissions)
    .where(
      and(eq(KIND[kind].submissionRepoId, repo.id), eq(submissions.checkpointId, checkpoint.id)),
    )
    .orderBy(desc(submissions.id))
    .limit(1)

  if (last && Date.now() - last.submittedAt.getTime() < COOLDOWN_MS) {
    return {
      success: false,
      error: 'Esperá unos segundos antes de volver a confirmar.',
    }
  }

  // DA-2: the repository is asked for by id, and the same call brings back the
  // name and the default branch. Nothing is written if the ref does not resolve.
  const resolved = await resolveRepositoryRef(context.installationId, githubRepoId, trimmed)

  if (!resolved) {
    return {
      success: false,
      error: `No encontramos "${trimmed}" en tu repositorio. Puede ser una rama, un tag o un commit.`,
    }
  }

  const { sha, committedAt } = resolved.commit

  // The double click. Confirming the same tree with the same declaration
  // twice is not a new submission, which is what makes the unique index the
  // first design wanted unnecessary. A changed declaration on the same SHA
  // still counts as a change — the student may be correcting what they wrote.
  if (last?.sha === sha && last?.aiDeclaration === trimmedDeclaration) {
    return { success: true, sha, unchanged: true, warning: null }
  }

  await db.insert(submissions).values({
    ...repoOwner(repo),
    checkpointId: checkpoint.id,
    sha,
    ref: trimmed,
    aiDeclaration: trimmedDeclaration,
    committedAt,
    submittedByUserId: Number(session.user.id),
  })

  // A warning, never a rejection: handing in a tag outside the default branch
  // is legitimate, and null means GitHub could not tell us — no scary message
  // we cannot back up
  const reachable = await isReachableFromDefaultBranch(
    context.installationId,
    resolved.fullName,
    resolved.defaultBranch,
    sha,
  )

  return {
    success: true,
    sha,
    unchanged: false,
    warning:
      reachable === false
        ? `Ojo: ese commit no está en la rama ${resolved.defaultBranch}. Si no era lo que querías, volvé a confirmar.`
        : null,
  }
}

type GradingRunForStudent = {
  status: 'leased' | 'succeeded' | 'failed'
  score: number | null
  output: string | null
  tests: unknown
}

/** Every attempt against one submission, newest first */
async function listGradingRuns(submissionId: number): Promise<GradingRunForStudent[]> {
  return db
    .select({
      status: gradingRuns.status,
      score: gradingRuns.score,
      output: gradingRuns.output,
      tests: gradingRuns.tests,
    })
    .from(gradingRuns)
    .where(eq(gradingRuns.submissionId, submissionId))
    .orderBy(desc(gradingRuns.id))
}

type GradingVisibilityContext = {
  closed: boolean
  /** The teacher's "Publicar resultados" — checkpoints.resultsPublishedAt */
  published: boolean
  deadlinePassed: boolean
}

/**
 * Gradescope's `visibility`, per test, from the autograder spec
 * (gradescope-autograders.readthedocs.io/en/latest/specs/). One divergence: a
 * test with no `visibility` reads as `after_published`, where Gradescope
 * reads it as `visible`. There the student is waiting for the result of what
 * they just uploaded; here grading only starts once the entrega closes, and
 * TP1 showed why a review comes first — an image missing `libprotobuf-dev`
 * failed a correct submission as "no compila". See docs/entregas.md.
 *
 * `after_due_date` is the deadline or the close, whichever comes first:
 * Gradescope waits for the late due date when late submissions are allowed,
 * and the close is what ends them here.
 */
function isVisibleToStudent(visibility: unknown, context: GradingVisibilityContext): boolean {
  switch (visibility) {
    case 'visible':
      return true
    case 'hidden':
      return false
    case 'after_due_date':
      return context.deadlinePassed || context.closed
    default:
      return context.published
  }
}

function hasTests(run: GradingRunForStudent): boolean {
  return Array.isArray(run.tests) && run.tests.length > 0
}

function tail(text: string | null): { text: string | null; truncated: boolean } {
  if (text === null || text.length <= STUDENT_OUTPUT_MAX_CHARS) return { text, truncated: false }
  return { text: text.slice(-STUDENT_OUTPUT_MAX_CHARS), truncated: true }
}

function numberOrNull(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null
}

/**
 * What the student sees of one submission's grading runs. Pure, so the
 * visibility rules are tested without a database.
 *
 * Reads the newest `succeeded` run — the lease never grades a submission
 * twice once one succeeded, so there is at most one. The overall `output`
 * (the build log) has no `visibility` of its own stored yet, so it follows
 * the default: shown once published.
 *
 * A `succeeded` run with no tests counts as a worker failure: it is what the
 * runner writes when it fails on its own before grading (`main` in
 * ~/fiuba/autograder/cmd/runner, "El autograder falló antes de poder
 * corregir"), and its output is that internal error, not the student's.
 * A build that breaks still lists every test, via the runner's `zeroed`.
 */
export function studentGradingView(
  runs: GradingRunForStudent[],
  context: GradingVisibilityContext,
): StudentGrading | null {
  const succeeded = runs.find((run) => run.status === 'succeeded' && hasTests(run))

  if (!succeeded) {
    if (runs.length === 0 && !context.closed) return null
    const onlyFailures = runs.length > 0 && runs.every((run) => run.status !== 'leased')
    return context.published && onlyFailures ? { state: 'failed' } : { state: 'pending' }
  }

  const all = Array.isArray(succeeded.tests)
    ? succeeded.tests.filter((test): test is Record<string, unknown> => typeof test === 'object' && test !== null)
    : []
  const visible = all.filter((test) => isVisibleToStudent(test.visibility, context))

  if (visible.length === 0 && !context.published) return { state: 'pending' }

  const allVisible = visible.length === all.length
  const maxScores = all.map((test) => numberOrNull(test.max_score))
  const scores = all.map((test) => numberOrNull(test.score))
  const sum = (values: (number | null)[]) =>
    values.every((value) => value !== null) ? values.reduce<number>((a, b) => a + b!, 0) : null

  const output = context.published ? tail(succeeded.output) : { text: null, truncated: false }

  return {
    state: 'graded',
    // The run's own `score` first: Gradescope's top-level score "overrides
    // total of tests if specified"
    score: allVisible && all.length > 0 ? (succeeded.score ?? sum(scores)) : null,
    maxScore: allVisible && all.length > 0 ? sum(maxScores) : null,
    output: output.text,
    outputTruncated: output.truncated,
    tests: visible.map((test) => {
      const testOutput = tail(typeof test.output === 'string' ? test.output : null)
      return {
        name: typeof test.name === 'string' ? test.name : '—',
        status: typeof test.status === 'string' ? test.status : null,
        score: numberOrNull(test.score),
        maxScore: numberOrNull(test.max_score),
        output: testOutput.text,
        truncated: testOutput.truncated,
      }
    }),
    hiddenTests: all.length - visible.length,
  }
}

/** Newest first, with the deadline applied to each row */
async function listSubmissions(
  repo: RepoRef,
  checkpointId: number,
  deadlineAt: Date | null,
): Promise<SubmissionRow[]> {
  const rows = await db
    .select({
      id: submissions.id,
      sha: submissions.sha,
      ref: submissions.ref,
      aiDeclaration: submissions.aiDeclaration,
      committedAt: submissions.committedAt,
      submittedAt: submissions.submittedAt,
      submittedBy: users.githubLogin,
    })
    .from(submissions)
    .leftJoin(users, eq(users.id, submissions.submittedByUserId))
    .where(
      and(eq(KIND[repo.kind].submissionRepoId, repo.id), eq(submissions.checkpointId, checkpointId)),
    )
    .orderBy(desc(submissions.id))

  const lateIds = rows.filter((row) => isLate(row.submittedAt, deadlineAt)).map((row) => row.id)

  const justified =
    lateIds.length === 0
      ? []
      : await db
          .select({ submissionId: lateSubmissionJustifications.submissionId })
          .from(lateSubmissionJustifications)
          .where(
            and(
              inArray(lateSubmissionJustifications.submissionId, lateIds),
              isNull(lateSubmissionJustifications.revokedAt),
            ),
          )

  const justifiedIds = new Set(justified.map((row) => row.submissionId))

  return rows.map((row) => ({
    ...row,
    late: isLate(row.submittedAt, deadlineAt),
    lateJustified: justifiedIds.has(row.id),
  }))
}

/**
 * The invitation, every one of the assignment's entregas and this student's
 * own repository row — or, on a group assignment, their team's — in one
 * query: one result row per entrega, since `checkpoints` is left-joined on
 * the assignment alone.
 *
 * The repository and the checkpoints are left joins on purpose: "no
 * repository yet" and "the teacher has not opened entregas" are different
 * answers, and both have their own message on the screen.
 */
async function loadContext(session: Session, key: string, kind: AssignmentKind) {
  const rows =
    kind === 'group' ? await loadGroupRows(session, key) : await loadIndividualRows(session, key)

  const [first] = rows
  if (!first) return null

  return {
    repo: first.repoId === null ? null : ({ kind, id: first.repoId } satisfies RepoRef),
    githubRepoId: first.githubRepoId,
    installationId: first.installationId,
    invitationsEnabled: first.invitationsEnabled,
    archivedAt: first.archivedAt,
    checkpoints: rows
      .filter((row) => row.checkpointId !== null)
      .map((row) => ({
        id: row.checkpointId!,
        title: row.title,
        deadlineAt: row.deadlineAt,
        closedAt: row.closedAt,
        autograderId: row.autograderId,
        resultsPublishedAt: row.resultsPublishedAt,
        // Null unless an active exemption matched the join
        exemptUntil: row.exemptionExpiresAt,
      })),
  }
}

const checkpointFields = {
  checkpointId: checkpoints.id,
  title: checkpoints.title,
  deadlineAt: checkpoints.deadlineAt,
  closedAt: checkpoints.closedAt,
  autograderId: checkpoints.autograderId,
  resultsPublishedAt: checkpoints.resultsPublishedAt,
  exemptionExpiresAt: submissionExemptions.expiresAt,
}

async function loadIndividualRows(session: Session, key: string) {
  const userId = Number(session.user.id)

  return db
    .select({
      repoId: assignmentRepos.id,
      githubRepoId: assignmentRepos.githubRepoId,
      installationId: organizations.installationId,
      invitationsEnabled: assignments.invitationsEnabled,
      archivedAt: organizations.archivedAt,
      ...checkpointFields,
    })
    .from(assignmentInvitations)
    .innerJoin(
      assignments,
      and(eq(assignments.id, assignmentInvitations.assignmentId), isNull(assignments.deletedAt)),
    )
    .innerJoin(
      organizations,
      and(eq(organizations.id, assignments.organizationId), isNull(organizations.deletedAt)),
    )
    .leftJoin(
      assignmentRepos,
      and(eq(assignmentRepos.assignmentId, assignments.id), eq(assignmentRepos.userId, userId)),
    )
    .leftJoin(checkpoints, eq(checkpoints.assignmentId, assignments.id))
    // At most one row per checkpoint: the index is unique on (checkpoint, repo)
    .leftJoin(
      submissionExemptions,
      and(
        eq(submissionExemptions.checkpointId, checkpoints.id),
        eq(submissionExemptions.assignmentRepoId, assignmentRepos.id),
        activeExemption(),
      ),
    )
    .where(and(eq(assignmentInvitations.key, key), isNull(assignmentInvitations.deletedAt)))
    // `id` breaks a tie on `position` — see the same comment on listCheckpoints
    .orderBy(checkpoints.position, checkpoints.id)
}

/**
 * The team is the caller's own in the assignment's set of teams — at most
 * one, by `index_groups_users_on_grouping_id_and_user_id` — so a student who
 * is not on a team, or whose team has no repository yet, gets no `repoId`.
 */
async function loadGroupRows(session: Session, key: string) {
  const userId = Number(session.user.id)

  return db
    .select({
      repoId: groupAssignmentRepos.id,
      githubRepoId: groupAssignmentRepos.githubRepoId,
      installationId: organizations.installationId,
      invitationsEnabled: groupAssignments.invitationsEnabled,
      archivedAt: organizations.archivedAt,
      ...checkpointFields,
    })
    .from(groupAssignmentInvitations)
    .innerJoin(
      groupAssignments,
      and(
        eq(groupAssignments.id, groupAssignmentInvitations.groupAssignmentId),
        isNull(groupAssignments.deletedAt),
      ),
    )
    .innerJoin(
      organizations,
      and(eq(organizations.id, groupAssignments.organizationId), isNull(organizations.deletedAt)),
    )
    .leftJoin(
      groupsUsers,
      and(eq(groupsUsers.groupingId, groupAssignments.groupingId), eq(groupsUsers.userId, userId)),
    )
    .leftJoin(
      groupAssignmentRepos,
      and(
        eq(groupAssignmentRepos.groupAssignmentId, groupAssignments.id),
        eq(groupAssignmentRepos.groupId, groupsUsers.groupId),
      ),
    )
    .leftJoin(checkpoints, eq(checkpoints.groupAssignmentId, groupAssignments.id))
    .leftJoin(
      submissionExemptions,
      and(
        eq(submissionExemptions.checkpointId, checkpoints.id),
        eq(submissionExemptions.groupAssignmentRepoId, groupAssignmentRepos.id),
        activeExemption(),
      ),
    )
    .where(
      and(eq(groupAssignmentInvitations.key, key), isNull(groupAssignmentInvitations.deletedAt)),
    )
    .orderBy(checkpoints.position, checkpoints.id)
}
