import { NextResponse } from 'next/server'
import type { Session } from 'next-auth'

import { auth } from '@/auth'
import { authenticateRequest } from '@/lib/api-key-request'
import type { AssignmentKind } from '@/lib/assignment-paths'
import { gradesCsv, groupGradeStudents, individualGradeStudents } from '@/lib/csv'
import { sessionForApiKey } from '@/lib/data/api-keys'
import { listAssignmentGrades, listCourseAssignments, listTeachingClassrooms } from '@/lib/data/grades'
import { listGroupAssignmentAcceptances } from '@/lib/data/groups'
import { listAssignmentAcceptances } from '@/lib/data/invitations'
import { currentInstallationId, findClassroomInstallation } from '@/lib/data/organizations'
import { findInstallationAccount } from '@/lib/github/organizations'
import { listRepositorySnapshots } from '@/lib/github/repositories'
import { toArgentinaIso } from '@/lib/dates'
import { isUsableSession } from '@/lib/session'

/**
 * Who is asking: a browser with its session cookie, or a script with
 * `Authorization: Bearer <key>` and the `grades` scope. Either way the readers
 * behind it are teacher-only. A Response when neither is usable: a 401 on the
 * JSON routes under /api/, which only a script reads, and a redirect to the
 * landing on `grades.csv`, which a browser opens — a script that forgot its
 * header must not get the landing's HTML to parse.
 */
async function requestSession(
  request: Request,
  { json }: { json: boolean },
): Promise<{ session: Session; viaKey: boolean } | Response> {
  const viaKey = request.headers.has('authorization')

  let session: Session | null
  if (viaKey) {
    const result = await authenticateRequest(request, 'grades')
    if (!result.ok) return result.response
    session = await sessionForApiKey(result.auth.userId)
  } else {
    session = await auth()
  }

  if (!isUsableSession(session)) {
    if (viaKey) return NextResponse.json({ error: 'API key inválida.' }, { status: 401 })
    return json
      ? NextResponse.json(
          { error: 'Falta autenticación: mandá Authorization: Bearer <key> con el scope grades.' },
          { status: 401 },
        )
      : NextResponse.redirect(new URL('/', request.url))
  }

  return { session, viaKey }
}

/**
 * The `grades.csv` of both kinds of assignment — see `gradesCsv` for the
 * columns and docs/entregas.md for what each one means.
 *
 * Two ways in, one URL: a browser with its session cookie, or a script with
 * `Authorization: Bearer <key>` and the `grades` scope, so the cátedra's
 * spreadsheet can pull it with curl. Either way it is teacher-only.
 */
export async function gradesExport(
  request: Request,
  slug: string,
  assignmentSlug: string,
  kind: AssignmentKind,
): Promise<Response> {
  const caller = await requestSession(request, { json: false })
  if (caller instanceof Response) return caller
  const { session, viaKey } = caller

  const [classroom, grades, students] = await Promise.all([
    findClassroomInstallation(session, slug),
    listAssignmentGrades(session, slug, assignmentSlug, kind),
    kind === 'group'
      ? listGroupAssignmentAcceptances(session, slug, assignmentSlug).then(
          (acceptances) => acceptances && groupGradeStudents(acceptances),
        )
      : listAssignmentAcceptances(session, slug, assignmentSlug).then(
          (acceptances) => acceptances && individualGradeStudents(acceptances),
        ),
  ])

  if (!classroom || !grades || !students) {
    return new NextResponse('No encontrado', { status: 404 })
  }

  // A key carries no GitHub token, so it cannot re-resolve an installation
  // that went stale: it only reads through the stored one
  const installationId = viaKey
    ? (await findInstallationAccount(classroom.installationId))
      ? classroom.installationId
      : null
    : await currentInstallationId(session, classroom)

  const repoIds = [
    ...new Set(students.map((student) => student.repoId).filter((id): id is number => id !== null)),
  ]

  // The organization is gone: the grades still export, without repositories
  const snapshots =
    installationId === null ? new Map() : await listRepositorySnapshots(installationId, repoIds)

  return new Response(gradesCsv(students, snapshots, grades.checkpoints), {
    headers: {
      'Content-Type': 'text/csv; charset=utf-8',
      'Content-Disposition': `attachment; filename="${assignmentSlug}-notas.csv"`,
      'Cache-Control': 'private, no-store',
    },
  })
}

/**
 * The classroom's assignments of both kinds with their entregas, as JSON, and
 * the `grades.csv` of each — so a script learns the course before pulling the
 * grades. Same callers and dates as the CSV (ISO 8601 at −03:00).
 */
export async function courseAssignmentsExport(request: Request, slug: string): Promise<Response> {
  const caller = await requestSession(request, { json: true })
  if (caller instanceof Response) return caller

  const course = await listCourseAssignments(caller.session, slug)
  if (!course) return NextResponse.json({ error: 'No encontrado' }, { status: 404 })

  const origin = new URL(request.url).origin
  const date = (value: Date | null) => (value ? toArgentinaIso(value) : null)

  return NextResponse.json(
    {
      classroom: course.classroom,
      assignments: course.assignments.map((assignment) => ({
        kind: assignment.kind,
        slug: assignment.slug,
        title: assignment.title,
        active: assignment.active,
        created_at: date(assignment.createdAt),
        grouping: assignment.grouping,
        max_members: assignment.maxMembers,
        grades_csv: `${origin}/classrooms/${course.classroom.slug}/${
          assignment.kind === 'group' ? 'group-assignments' : 'assignments'
        }/${assignment.slug}/grades.csv`,
        checkpoints: assignment.checkpoints.map((checkpoint) => ({
          title: checkpoint.title,
          deadline_at: date(checkpoint.deadlineAt),
          closed_at: date(checkpoint.closedAt),
          autograder_id: checkpoint.autograderId,
          results_published_at: date(checkpoint.resultsPublishedAt),
        })),
      })),
    },
    { headers: { 'Cache-Control': 'private, no-store' } },
  )
}

/**
 * The classrooms the caller teaches, as JSON, each with the URL of its
 * assignment listing — the first request of a script that knows nothing yet.
 * Same callers as the rest of this module.
 */
export async function teachingClassroomsExport(request: Request): Promise<Response> {
  const caller = await requestSession(request, { json: true })
  if (caller instanceof Response) return caller

  const classrooms = await listTeachingClassrooms(caller.session)
  const origin = new URL(request.url).origin

  return NextResponse.json(
    {
      classrooms: classrooms.map((classroom) => ({
        slug: classroom.slug,
        title: classroom.title,
        archived: classroom.archived,
        created_at: toArgentinaIso(classroom.createdAt),
        assignments: `${origin}/api/classrooms/${classroom.slug}/assignments`,
      })),
    },
    { headers: { 'Cache-Control': 'private, no-store' } },
  )
}
