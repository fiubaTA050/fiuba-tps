import 'server-only'

import { and, asc, desc, eq, inArray, isNull, or } from 'drizzle-orm'
import type { Session } from 'next-auth'

import {
  assignments,
  checkpoints,
  gradingRuns,
  groupAssignments,
  groupings,
  organizations,
  organizationsUsers,
  lateSubmissionJustifications,
  submissionExemptions,
  submissions,
} from '@/db/schema'
import { KIND, activeExemption, findTeachingAssignment, type AssignmentKind } from '@/lib/data/assignment-kind'
import { isLate, submissionsWithFeedback } from '@/lib/data/submissions'
import { db } from '@/lib/db'

/**
 * The grades export: every entrega of an assignment with what the cátedra
 * needs to grade it — the current submission, its lateness, the automated
 * grading — keyed by GitHub repo id like `listAssignmentSubmissions`.
 *
 * No equivalent in the original: its "Download grades" (live site) reads
 * autograding points it computed itself, and the archived code has no grade
 * at all. Teacher-only — `findTeachingAssignment`, never `allowAssistant`,
 * as AGENTS.md says TAs do not export.
 */

/**
 * What the automated grading of the current submission stands at.
 * `failed` is the worker failing, not the student: a student failing tests is
 * a `succeeded` run with `testsPassed < testsTotal`.
 */
export type AutograderStatus = 'succeeded' | 'failed' | 'leased' | 'pending'

export type RepoGrade = {
  sha: string
  submittedAt: Date
  late: boolean
  /** Has an active justification. Only ever true when `late` is */
  lateJustified: boolean
  /** Null when the entrega has no autograder */
  autograderStatus: AutograderStatus | null
  score: number | null
  /** Sum of the tests' `max_score`: the run does not store a maximum of its own */
  maxScore: number | null
  testsPassed: number | null
  testsTotal: number | null
  /** Has a devolución written, approved or not, published or not */
  hasFeedback: boolean
}

export type CheckpointGrades = {
  id: number
  title: string | null
  deadlineAt: Date | null
  closedAt: Date | null
  resultsPublishedAt: Date | null
  autograded: boolean
  /** Active exemptions from the close, by GitHub repo id */
  exemptUntil: Map<number, Date>
  byRepoId: Map<number, RepoGrade>
}

export async function listAssignmentGrades(
  session: Session,
  classroomSlug: string,
  assignmentSlug: string,
  kind: AssignmentKind,
): Promise<{ checkpoints: CheckpointGrades[] } | null> {
  const found = await findTeachingAssignment(session, classroomSlug, assignmentSlug, kind)
  if (!found?.assignment) return null

  const k = KIND[kind]

  const checkpointRows = await db
    .select({
      id: checkpoints.id,
      title: checkpoints.title,
      deadlineAt: checkpoints.deadlineAt,
      closedAt: checkpoints.closedAt,
      resultsPublishedAt: checkpoints.resultsPublishedAt,
      autograderId: checkpoints.autograderId,
    })
    .from(checkpoints)
    .where(eq(k.checkpointAssignmentId, found.assignment.id))
    .orderBy(checkpoints.position, checkpoints.id)

  if (checkpointRows.length === 0) return { checkpoints: [] }

  const checkpointIds = checkpointRows.map((row) => row.id)

  // The current submission of every (repo, checkpoint): the last row by id,
  // the same reading as listAssignmentSubmissions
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
    .where(inArray(submissions.checkpointId, checkpointIds))
    .orderBy(k.submissionRepoId, submissions.checkpointId, desc(submissions.id))

  const submissionIds = rows.map((row) => row.id)

  const [runs, justified, feedback, exemptions] = await Promise.all([
    submissionIds.length === 0
      ? []
      : db
          .select({
            submissionId: gradingRuns.submissionId,
            status: gradingRuns.status,
            expiresAt: gradingRuns.expiresAt,
            score: gradingRuns.score,
            tests: gradingRuns.tests,
          })
          .from(gradingRuns)
          .where(inArray(gradingRuns.submissionId, submissionIds))
          .orderBy(gradingRuns.id),
    submissionIds.length === 0
      ? []
      : db
          .select({ submissionId: lateSubmissionJustifications.submissionId })
          .from(lateSubmissionJustifications)
          .where(
            and(
              inArray(lateSubmissionJustifications.submissionId, submissionIds),
              isNull(lateSubmissionJustifications.revokedAt),
            ),
          ),
    submissionsWithFeedback(submissionIds),
    db
      .select({
        checkpointId: submissionExemptions.checkpointId,
        githubRepoId: k.repos.githubRepoId,
        expiresAt: submissionExemptions.expiresAt,
      })
      .from(submissionExemptions)
      .innerJoin(k.repos, eq(k.repos.id, k.exemptionRepoId))
      .where(and(inArray(submissionExemptions.checkpointId, checkpointIds), activeExemption())),
  ])

  const runsBySubmission = new Map<number, RunRow[]>()
  for (const run of runs) {
    runsBySubmission.set(run.submissionId, [...(runsBySubmission.get(run.submissionId) ?? []), run])
  }
  const justifiedIds = new Set(justified.map((row) => row.submissionId))

  const byCheckpoint = new Map(
    checkpointRows.map((row) => [row.id, new Map<number, RepoGrade>()]),
  )
  const checkpointById = new Map(checkpointRows.map((row) => [row.id, row]))

  for (const row of rows) {
    const checkpoint = checkpointById.get(row.checkpointId)!
    const late = isLate(row.submittedAt, checkpoint.deadlineAt)
    const grading =
      checkpoint.autograderId === null
        ? null
        : summarizeRuns(runsBySubmission.get(row.id) ?? [])

    byCheckpoint.get(row.checkpointId)!.set(row.githubRepoId, {
      sha: row.sha,
      submittedAt: row.submittedAt,
      late,
      lateJustified: late && justifiedIds.has(row.id),
      autograderStatus: grading?.status ?? null,
      score: grading?.score ?? null,
      maxScore: grading?.maxScore ?? null,
      testsPassed: grading?.testsPassed ?? null,
      testsTotal: grading?.testsTotal ?? null,
      hasFeedback: feedback.present.has(row.id),
    })
  }

  const exemptByCheckpoint = new Map(checkpointRows.map((row) => [row.id, new Map<number, Date>()]))
  for (const row of exemptions) {
    exemptByCheckpoint.get(row.checkpointId)!.set(row.githubRepoId, row.expiresAt)
  }

  return {
    checkpoints: checkpointRows.map((row) => ({
      id: row.id,
      title: row.title,
      deadlineAt: row.deadlineAt,
      closedAt: row.closedAt,
      resultsPublishedAt: row.resultsPublishedAt,
      autograded: row.autograderId !== null,
      exemptUntil: exemptByCheckpoint.get(row.id)!,
      byRepoId: byCheckpoint.get(row.id)!,
    })),
  }
}

type RunRow = {
  status: 'leased' | 'succeeded' | 'failed'
  expiresAt: Date
  score: number | null
  tests: unknown
}

/**
 * A succeeded run wins — the lease never hands out a submission that has one,
 * so there is at most one. Otherwise the latest attempt: a lease still running,
 * or the worker's last failure. An expired lease with nothing after it is
 * back in the queue, so it reads as pending.
 */
function summarizeRuns(runs: RunRow[]): {
  status: AutograderStatus
  score: number | null
  maxScore: number | null
  testsPassed: number | null
  testsTotal: number | null
} {
  const succeeded = runs.find((run) => run.status === 'succeeded')
  if (succeeded) {
    const tests = Array.isArray(succeeded.tests) ? (succeeded.tests as unknown[]) : []
    return {
      status: 'succeeded',
      score: succeeded.score,
      maxScore: tests.reduce<number>((sum, test) => sum + numberField(test, 'max_score'), 0),
      testsPassed: tests.filter((test) => field(test, 'status') === 'passed').length,
      testsTotal: tests.length,
    }
  }

  const none = { score: null, maxScore: null, testsPassed: null, testsTotal: null }
  const last = runs.at(-1)
  if (last?.status === 'leased' && last.expiresAt.getTime() > Date.now()) {
    return { status: 'leased', ...none }
  }
  if (runs.some((run) => run.status === 'failed')) return { status: 'failed', ...none }
  return { status: 'pending', ...none }
}

function field(value: unknown, name: string): unknown {
  return typeof value === 'object' && value !== null ? (value as Record<string, unknown>)[name] : undefined
}

function numberField(value: unknown, name: string): number {
  const n = field(value, name)
  return typeof n === 'number' && Number.isFinite(n) ? n : 0
}

export type CourseCheckpoint = {
  title: string | null
  deadlineAt: Date | null
  closedAt: Date | null
  autograderId: string | null
  resultsPublishedAt: Date | null
}

export type CourseAssignment = {
  kind: AssignmentKind
  slug: string
  title: string
  /** Accepting invitations and confirmations: the Activo/Inactivo of the dashboard */
  active: boolean
  createdAt: Date
  /** Group assignments only: the team set and its size cap (null is no cap) */
  grouping: string | null
  maxMembers: number | null
  /** In `position` order — the order the edit screen and the dashboard tabs use */
  checkpoints: CourseCheckpoint[]
}

export type CourseAssignments = {
  classroom: { slug: string; title: string; archived: boolean }
  /** Both kinds together, by creation: the order the teacher built the course in */
  assignments: CourseAssignment[]
}

/**
 * Every live assignment of a classroom, of both kinds, with its entregas —
 * what a script needs to know before pulling each `grades.csv`. Teacher-only,
 * like the export itself.
 */
export async function listCourseAssignments(
  session: Session,
  classroomSlug: string,
): Promise<CourseAssignments | null> {
  const [classroom] = await db
    .select({
      id: organizations.id,
      slug: organizations.slug,
      title: organizations.title,
      archivedAt: organizations.archivedAt,
    })
    .from(organizations)
    .innerJoin(organizationsUsers, eq(organizationsUsers.organizationId, organizations.id))
    .where(
      and(
        eq(organizations.slug, classroomSlug),
        eq(organizationsUsers.userId, Number(session.user.id)),
        isNull(organizations.deletedAt),
      ),
    )
  if (!classroom) return null

  const [individual, group] = await Promise.all([
    db
      .select({
        id: assignments.id,
        slug: assignments.slug,
        title: assignments.title,
        active: assignments.invitationsEnabled,
        createdAt: assignments.createdAt,
      })
      .from(assignments)
      .where(and(eq(assignments.organizationId, classroom.id), isNull(assignments.deletedAt))),
    db
      .select({
        id: groupAssignments.id,
        slug: groupAssignments.slug,
        title: groupAssignments.title,
        active: groupAssignments.invitationsEnabled,
        createdAt: groupAssignments.createdAt,
        grouping: groupings.title,
        maxMembers: groupAssignments.maxMembers,
      })
      .from(groupAssignments)
      .innerJoin(groupings, eq(groupings.id, groupAssignments.groupingId))
      .where(
        and(eq(groupAssignments.organizationId, classroom.id), isNull(groupAssignments.deletedAt)),
      ),
  ])

  const individualIds = individual.map((row) => row.id)
  const groupIds = group.map((row) => row.id)

  const checkpointRows =
    individualIds.length + groupIds.length === 0
      ? []
      : await db
          .select({
            assignmentId: checkpoints.assignmentId,
            groupAssignmentId: checkpoints.groupAssignmentId,
            title: checkpoints.title,
            deadlineAt: checkpoints.deadlineAt,
            closedAt: checkpoints.closedAt,
            autograderId: checkpoints.autograderId,
            resultsPublishedAt: checkpoints.resultsPublishedAt,
          })
          .from(checkpoints)
          .where(
            or(
              individualIds.length > 0 ? inArray(checkpoints.assignmentId, individualIds) : undefined,
              groupIds.length > 0 ? inArray(checkpoints.groupAssignmentId, groupIds) : undefined,
            ),
          )
          .orderBy(asc(checkpoints.position), asc(checkpoints.id))

  const of = (key: 'assignmentId' | 'groupAssignmentId', id: number): CourseCheckpoint[] =>
    checkpointRows
      .filter((row) => row[key] === id)
      .map((row) => ({
        title: row.title,
        deadlineAt: row.deadlineAt,
        closedAt: row.closedAt,
        autograderId: row.autograderId,
        resultsPublishedAt: row.resultsPublishedAt,
      }))

  return {
    classroom: {
      slug: classroom.slug,
      title: classroom.title,
      archived: classroom.archivedAt !== null,
    },
    assignments: [
      ...individual.map(({ id, ...row }) => ({
        kind: 'individual' as const,
        ...row,
        grouping: null,
        maxMembers: null,
        checkpoints: of('assignmentId', id),
      })),
      ...group.map(({ id, ...row }) => ({
        kind: 'group' as const,
        ...row,
        checkpoints: of('groupAssignmentId', id),
      })),
    ].sort((a, b) => a.createdAt.getTime() - b.createdAt.getTime()),
  }
}

export type TeachingClassroomListItem = {
  slug: string
  title: string
  archived: boolean
  createdAt: Date
}

/**
 * The classrooms the caller teaches, newest first — where a script starts
 * when it does not know a classroom's slug. Teacher-only like the rest of
 * this module: a TA's classrooms are not listed, as a key never carries that
 * role.
 */
export async function listTeachingClassrooms(session: Session): Promise<TeachingClassroomListItem[]> {
  const rows = await db
    .select({
      slug: organizations.slug,
      title: organizations.title,
      archivedAt: organizations.archivedAt,
      createdAt: organizations.createdAt,
    })
    .from(organizations)
    .innerJoin(organizationsUsers, eq(organizationsUsers.organizationId, organizations.id))
    .where(
      and(
        eq(organizationsUsers.userId, Number(session.user.id)),
        isNull(organizations.deletedAt),
      ),
    )
    .orderBy(desc(organizations.createdAt), desc(organizations.id))

  return rows.map(({ archivedAt, ...row }) => ({ ...row, archived: archivedAt !== null }))
}
