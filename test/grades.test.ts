import { createHash } from 'node:crypto'

import type { Session } from 'next-auth'
import { beforeEach, describe, expect, it, vi } from 'vitest'

import {
  apiKeys,
  assignmentInvitations,
  assignmentRepos,
  assignments,
  checkpoints,
  gradingRuns,
  groupAssignments,
  groupings,
  inviteStatuses,
  lateSubmissionJustifications,
  organizations,
  organizationsUsers,
  submissionExemptions,
  submissionFeedbacks,
  submissions,
  teachingAssistants,
  users,
} from '@/db/schema'

import { createTestDatabase } from './helpers/db'
import { checkedRoute } from './helpers/openapi'

/**
 * The grades export (`grades.csv`): the data layer that reads it and the
 * route that serves it, by browser session and by API key. No spec to port —
 * the original has no grade of its own — so the cases come from the columns
 * agreed with the cátedra's spreadsheet.
 */

let db: Awaited<ReturnType<typeof createTestDatabase>>['db']
let browserSession: Session | null = null

vi.mock('@/lib/db', () => ({
  get db() {
    return db
  },
}))

vi.mock('@/auth', () => ({ auth: async () => browserSession }))

vi.mock('@/lib/github/organizations', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/github/organizations')>()),
  findInstallationAccount: async () => ({ login: 'fiubaTA050-labs' }),
}))

vi.mock('@/lib/github/repositories', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/github/repositories')>()),
  listRepositorySnapshots: async (_installationId: number, ids: number[]) =>
    new Map(
      ids.map((id) => [
        id,
        { fullName: `fiubaTA050-labs/repo-${id}`, htmlUrl: `https://github.com/fiubaTA050-labs/repo-${id}` },
      ]),
    ),
}))

const { listAssignmentGrades } = await import('@/lib/data/grades')
// Every response these tests get is also checked against docs/openapi.json
const classroomsRoute = checkedRoute(
  '/api/classrooms',
  'get',
  (await import('@/app/api/classrooms/route')).GET,
)
const assignmentsRoute = checkedRoute(
  '/api/classrooms/{slug}/assignments',
  'get',
  (await import('@/app/api/classrooms/[slug]/assignments/route')).GET,
)
const gradesRoute = checkedRoute(
  '/classrooms/{slug}/assignments/{assignmentSlug}/grades.csv',
  'get',
  (await import('@/app/classrooms/[slug]/assignments/[assignmentSlug]/grades.csv/route')).GET,
)

let nextId = 1

beforeEach(async () => {
  ;({ db } = await createTestDatabase())
  browserSession = null
  nextId = 1
})

async function user(login: string): Promise<Session> {
  const uid = nextId++
  const [row] = await db.insert(users).values({ uid, githubLogin: login }).returning({ id: users.id })
  return {
    accessToken: 'gho_test',
    expires: new Date(Date.now() + 3_600_000).toISOString(),
    via: 'browser',
    user: { id: String(row.id), uid, githubLogin: login },
  } as Session
}

const DEADLINE = new Date('2026-09-11T23:59:00-03:00')

/** A classroom with no roster, one assignment, two checkpoints and three students who accepted */
async function fixture() {
  const profe = await user('profe')
  const [classroom] = await db
    .insert(organizations)
    .values({ githubId: 77, installationId: 77, title: '2026b', slug: '2026b' })
    .returning({ id: organizations.id })
  await db.insert(organizationsUsers).values({ organizationId: classroom.id, userId: Number(profe.user.id) })

  const [assignment] = await db
    .insert(assignments)
    .values({ organizationId: classroom.id, creatorId: Number(profe.user.id), title: 'TP1', slug: 'tp1' })
    .returning({ id: assignments.id })
  const [invitation] = await db
    .insert(assignmentInvitations)
    .values({ assignmentId: assignment.id, key: 'k' })
    .returning({ id: assignmentInvitations.id })

  const [graded, plain] = await db
    .insert(checkpoints)
    .values([
      { assignmentId: assignment.id, title: '1A', deadlineAt: DEADLINE, autograderId: 'tp1', position: 0 },
      { assignmentId: assignment.id, title: '1B', deadlineAt: null, position: 1 },
    ])
    .returning({ id: checkpoints.id })

  const repos: Record<string, number> = {}
  for (const login of ['atiempo', 'tarde', 'nada']) {
    const alumna = await user(login)
    await db
      .insert(inviteStatuses)
      .values({ assignmentInvitationId: invitation.id, userId: Number(alumna.user.id), status: 'completed' })
    const githubRepoId = 9000 + nextId
    const [repo] = await db
      .insert(assignmentRepos)
      .values({ assignmentId: assignment.id, userId: Number(alumna.user.id), githubRepoId })
      .returning({ id: assignmentRepos.id })
    repos[login] = repo.id
    repos[`${login}:github`] = githubRepoId
    repos[`${login}:user`] = Number(alumna.user.id)
  }

  const submit = async (login: string, checkpointId: number, submittedAt: Date, sha: string) => {
    const [row] = await db
      .insert(submissions)
      .values({
        assignmentRepoId: repos[login],
        checkpointId,
        sha,
        ref: 'main',
        committedAt: submittedAt,
        submittedAt,
        submittedByUserId: repos[`${login}:user`],
      })
      .returning({ id: submissions.id })
    return row.id
  }

  return { profe, classroomId: classroom.id, graded: graded.id, plain: plain.id, repos, submit }
}

describe('listAssignmentGrades', () => {
  it('reads the current submission, its lateness and its automated grading', async () => {
    const f = await fixture()

    // An earlier on-time submission the late one replaces: the current is the last row
    await f.submit('tarde', f.graded, new Date('2026-09-10T12:00:00Z'), 'a'.repeat(40))
    const late = await f.submit('tarde', f.graded, new Date('2026-09-13T14:59:00-03:00'), 'b'.repeat(40))
    await db.insert(lateSubmissionJustifications).values({
      submissionId: late,
      reason: 'certificado',
      createdByUserId: Number(f.profe.user.id),
    })

    const onTime = await f.submit('atiempo', f.graded, new Date('2026-09-11T20:00:00-03:00'), 'c'.repeat(40))
    await db.insert(gradingRuns).values([
      { submissionId: onTime, status: 'failed', expiresAt: new Date() },
      {
        submissionId: onTime,
        status: 'succeeded',
        expiresAt: new Date(),
        score: 7.5,
        tests: [
          { name: 'a', score: 5, max_score: 5, status: 'passed' },
          { name: 'b', score: 2.5, max_score: 5, status: 'failed' },
        ],
      },
    ])
    await db.insert(submissionFeedbacks).values({
      submissionId: onTime,
      body: 'Bien',
      createdByUserId: Number(f.profe.user.id),
    })
    await db.insert(submissionExemptions).values({
      checkpointId: f.graded,
      assignmentRepoId: f.repos.nada,
      createdByUserId: Number(f.profe.user.id),
      expiresAt: new Date('2099-01-01T00:00:00Z'),
    })

    const result = await listAssignmentGrades(f.profe, '2026b', 'tp1', 'individual')
    const [cp1, cp2] = result!.checkpoints

    expect(cp1.title).toBe('1A')
    expect(cp1.autograded).toBe(true)
    expect(cp1.byRepoId.get(f.repos['atiempo:github'])).toMatchObject({
      sha: 'c'.repeat(40),
      late: false,
      lateJustified: false,
      autograderStatus: 'succeeded',
      score: 7.5,
      maxScore: 10,
      testsPassed: 1,
      testsTotal: 2,
      hasFeedback: true,
    })
    expect(cp1.byRepoId.get(f.repos['tarde:github'])).toMatchObject({
      sha: 'b'.repeat(40),
      late: true,
      lateJustified: true,
      autograderStatus: 'pending',
      score: null,
      hasFeedback: false,
    })
    expect(cp1.byRepoId.has(f.repos['nada:github'])).toBe(false)
    expect(cp1.exemptUntil.get(f.repos['nada:github'])).toEqual(new Date('2099-01-01T00:00:00Z'))

    expect(cp2.autograded).toBe(false)
    expect(cp2.byRepoId.size).toBe(0)
  })

  it('reads a failed worker as failed, not as the student failing', async () => {
    const f = await fixture()
    const id = await f.submit('atiempo', f.graded, new Date('2026-09-10T12:00:00Z'), 'c'.repeat(40))
    await db.insert(gradingRuns).values({ submissionId: id, status: 'failed', expiresAt: new Date() })

    const result = await listAssignmentGrades(f.profe, '2026b', 'tp1', 'individual')
    expect(result!.checkpoints[0].byRepoId.get(f.repos['atiempo:github'])?.autograderStatus).toBe('failed')
  })

  it('keeps tests_total when every test failed, as the runner writes a build that broke', async () => {
    const f = await fixture()
    const id = await f.submit('atiempo', f.graded, new Date('2026-09-10T12:00:00Z'), 'c'.repeat(40))
    // ~/fiuba/autograder's `zeroed`: every test listed, failed, score 0
    await db.insert(gradingRuns).values({
      submissionId: id,
      status: 'succeeded',
      expiresAt: new Date(),
      score: 0,
      tests: [
        { name: 'a', score: 0, max_score: 50, status: 'failed' },
        { name: 'b', score: 0, max_score: 50, status: 'failed' },
      ],
    })

    const result = await listAssignmentGrades(f.profe, '2026b', 'tp1', 'individual')
    expect(result!.checkpoints[0].byRepoId.get(f.repos['atiempo:github'])).toMatchObject({
      autograderStatus: 'succeeded',
      score: 0,
      maxScore: 100,
      testsPassed: 0,
      testsTotal: 2,
    })
  })

  it('leaves the automated grading empty on an entrega with no autograder', async () => {
    const f = await fixture()
    await f.submit('atiempo', f.plain, new Date('2026-09-10T12:00:00Z'), 'c'.repeat(40))

    const result = await listAssignmentGrades(f.profe, '2026b', 'tp1', 'individual')
    expect(result!.checkpoints[1].byRepoId.get(f.repos['atiempo:github'])).toMatchObject({
      autograderStatus: null,
      score: null,
      late: false,
    })
  })

  it('is null for someone who does not teach the classroom', async () => {
    await fixture()
    const otro = await user('otro')
    expect(await listAssignmentGrades(otro, '2026b', 'tp1', 'individual')).toBeNull()
  })
})

describe('GET grades.csv', () => {
  async function apiKey(userId: number, scopes: string[]): Promise<string> {
    const raw = `raw-${nextId++}`
    await db.insert(apiKeys).values({
      userId,
      label: 'planilla',
      keyHash: createHash('sha256').update(raw).digest('hex'),
      scopes,
    })
    return raw
  }

  function get(key?: string): Promise<Response> {
    return gradesRoute(
      new Request('https://example.com/classrooms/2026b/assignments/tp1/grades.csv', {
        headers: key ? { authorization: `Bearer ${key}` } : {},
      }),
      { params: Promise.resolve({ slug: '2026b', assignmentSlug: 'tp1' }) },
    )
  }

  it('serves the long format to a teacher with a grades key', async () => {
    const f = await fixture()
    await f.submit('tarde', f.graded, new Date('2026-09-13T14:59:00-03:00'), 'b'.repeat(40))

    const response = await get(await apiKey(Number(f.profe.user.id), ['grades']))
    expect(response.status).toBe(200)
    expect(response.headers.get('content-disposition')).toContain('tp1-notas.csv')

    const lines = (await response.text()).trim().split('\n')
    expect(lines[0]).toBe(
      '"roster_identifier","github_username","group_name","student_repository_url","checkpoint","deadline_at","closed_at","submitted_at","sha","days_late","late_justified","extension_until","autograder_status","score","max_score","tests_passed","tests_total","results_published","has_feedback"',
    )
    // Three students × two checkpoints
    expect(lines).toHaveLength(7)

    const tarde = lines.find((line) => line.includes('"tarde"') && line.includes('"1A"'))!
    expect(tarde).toBe(
      `"","tarde","","https://github.com/fiubaTA050-labs/repo-${f.repos['tarde:github']}","1A","2026-09-11T23:59:00-03:00","","2026-09-13T14:59:00-03:00","${'b'.repeat(40)}","1.625","false","","pending","","","","","false","false"`,
    )

    // No submission: the student is still a row, with the entrega columns empty
    const nada = lines.find((line) => line.includes('"nada"') && line.includes('"1B"'))!
    expect(nada).toBe(
      `"","nada","","https://github.com/fiubaTA050-labs/repo-${f.repos['nada:github']}","1B","","","","","","","","","","","","","false",""`,
    )
  })

  it('refuses a key without the grades scope', async () => {
    const f = await fixture()
    const response = await get(await apiKey(Number(f.profe.user.id), ['grading']))
    expect(response.status).toBe(401)
  })

  it('answers 404 to a key whose owner does not teach the classroom', async () => {
    await fixture()
    const otro = await user('otro')
    const response = await get(await apiKey(Number(otro.user.id), ['grades']))
    expect(response.status).toBe(404)
  })

  it('serves a teacher signed in through the browser', async () => {
    const f = await fixture()
    browserSession = f.profe
    const response = await get()
    expect(response.status).toBe(200)
  })

  it('sends a browser with no session to the landing', async () => {
    await fixture()
    const response = await get()
    expect(response.status).toBe(307)
  })
})

describe('GET /api/classrooms/:slug/assignments', () => {
  async function apiKey(userId: number, scopes: string[]): Promise<string> {
    const raw = `raw-${nextId++}`
    await db.insert(apiKeys).values({
      userId,
      label: 'planilla',
      keyHash: createHash('sha256').update(raw).digest('hex'),
      scopes,
    })
    return raw
  }

  function get(key?: string): Promise<Response> {
    return assignmentsRoute(
      new Request('https://example.com/api/classrooms/2026b/assignments', {
        headers: key ? { authorization: `Bearer ${key}` } : {},
      }),
      { params: Promise.resolve({ slug: '2026b' }) },
    )
  }

  it('lists both kinds by creation, with their entregas and grades.csv', async () => {
    const f = await fixture()
    const profeId = Number(f.profe.user.id)
    const [grouping] = await db
      .insert(groupings)
      .values({ organizationId: f.classroomId, title: 'Grupos 2026b', slug: 'grupos-2026b' })
      .returning({ id: groupings.id })
    const [tp3] = await db
      .insert(groupAssignments)
      .values({
        organizationId: f.classroomId,
        groupingId: grouping.id,
        creatorId: profeId,
        title: 'TP3',
        slug: 'tp3',
        maxMembers: 3,
        invitationsEnabled: false,
        createdAt: new Date('2099-01-01T00:00:00Z'),
      })
      .returning({ id: groupAssignments.id })
    await db.insert(checkpoints).values({ groupAssignmentId: tp3.id, title: null })
    // Deleted: not listed
    await db.insert(groupAssignments).values({
      organizationId: f.classroomId,
      groupingId: grouping.id,
      creatorId: profeId,
      title: 'Viejo',
      slug: 'viejo',
      deletedAt: new Date(),
    })

    const response = await get(await apiKey(profeId, ['grades']))
    expect(response.status).toBe(200)
    expect(await response.json()).toEqual({
      classroom: { slug: '2026b', title: '2026b', archived: false },
      assignments: [
        {
          kind: 'individual',
          slug: 'tp1',
          title: 'TP1',
          active: true,
          created_at: expect.stringMatching(/-03:00$/),
          grouping: null,
          max_members: null,
          grades_csv: 'https://example.com/classrooms/2026b/assignments/tp1/grades.csv',
          checkpoints: [
            {
              title: '1A',
              deadline_at: '2026-09-11T23:59:00-03:00',
              closed_at: null,
              autograder_id: 'tp1',
              results_published_at: null,
            },
            { title: '1B', deadline_at: null, closed_at: null, autograder_id: null, results_published_at: null },
          ],
        },
        {
          kind: 'group',
          slug: 'tp3',
          title: 'TP3',
          active: false,
          created_at: '2098-12-31T21:00:00-03:00',
          grouping: 'Grupos 2026b',
          max_members: 3,
          grades_csv: 'https://example.com/classrooms/2026b/group-assignments/tp3/grades.csv',
          checkpoints: [
            { title: null, deadline_at: null, closed_at: null, autograder_id: null, results_published_at: null },
          ],
        },
      ],
    })
  })

  it('answers 404 to a key whose owner does not teach the classroom', async () => {
    await fixture()
    const otro = await user('otro')
    expect((await get(await apiKey(Number(otro.user.id), ['grades']))).status).toBe(404)
  })

  it('answers 401 in JSON, not a redirect, to a script with no header', async () => {
    await fixture()
    expect((await get()).status).toBe(401)
  })

  it('refuses a key without the grades scope', async () => {
    const f = await fixture()
    expect((await get(await apiKey(Number(f.profe.user.id), ['grading']))).status).toBe(401)
  })
})

describe('GET /api/classrooms', () => {
  async function apiKey(userId: number, scopes: string[]): Promise<string> {
    const raw = `raw-${nextId++}`
    await db.insert(apiKeys).values({
      userId,
      label: 'planilla',
      keyHash: createHash('sha256').update(raw).digest('hex'),
      scopes,
    })
    return raw
  }

  function get(key?: string): Promise<Response> {
    return classroomsRoute(
      new Request('https://example.com/api/classrooms', {
        headers: key ? { authorization: `Bearer ${key}` } : {},
      }),
    )
  }

  it("lists the key owner's classrooms, newest first, with their assignment listing", async () => {
    const f = await fixture()
    const profeId = Number(f.profe.user.id)
    const [nuevo] = await db
      .insert(organizations)
      .values({
        githubId: 77,
        installationId: 77,
        title: '2027a',
        slug: '2027a',
        archivedAt: new Date(),
        createdAt: new Date('2099-01-01T00:00:00Z'),
      })
      .returning({ id: organizations.id })
    await db.insert(organizationsUsers).values({ organizationId: nuevo.id, userId: profeId })
    // Deleted, and someone else's: neither is listed
    const [borrado] = await db
      .insert(organizations)
      .values({ githubId: 77, installationId: 77, title: 'viejo', slug: 'viejo', deletedAt: new Date() })
      .returning({ id: organizations.id })
    await db.insert(organizationsUsers).values({ organizationId: borrado.id, userId: profeId })
    const otro = await user('otro')
    const [ajeno] = await db
      .insert(organizations)
      .values({ githubId: 78, installationId: 78, title: 'ajeno', slug: 'ajeno' })
      .returning({ id: organizations.id })
    await db.insert(organizationsUsers).values({ organizationId: ajeno.id, userId: Number(otro.user.id) })

    const response = await get(await apiKey(profeId, ['grades']))
    expect(response.status).toBe(200)
    expect(await response.json()).toEqual({
      classrooms: [
        {
          slug: '2027a',
          title: '2027a',
          archived: true,
          created_at: '2098-12-31T21:00:00-03:00',
          assignments: 'https://example.com/api/classrooms/2027a/assignments',
        },
        {
          slug: '2026b',
          title: '2026b',
          archived: false,
          created_at: expect.stringMatching(/-03:00$/),
          assignments: 'https://example.com/api/classrooms/2026b/assignments',
        },
      ],
    })
  })

  it('is an empty list for a key whose owner teaches nothing', async () => {
    await fixture()
    const otro = await user('otro')
    const response = await get(await apiKey(Number(otro.user.id), ['grades']))
    expect(response.status).toBe(200)
    expect(await response.json()).toEqual({ classrooms: [] })
  })

  it('refuses a key without the grades scope', async () => {
    const f = await fixture()
    expect((await get(await apiKey(Number(f.profe.user.id), ['grading']))).status).toBe(401)
  })

  it('serves a teacher signed in through the browser', async () => {
    const f = await fixture()
    browserSession = f.profe
    const response = await get()
    expect(response.status).toBe(200)
    expect((await response.json()).classrooms).toHaveLength(1)
  })
  it("does not list a teaching assistant's classroom, even through the browser", async () => {
    const f = await fixture()
    const ayudante = await user('ayudante')
    await db.insert(teachingAssistants).values({
      organizationId: f.classroomId,
      userId: Number(ayudante.user.id),
      createdByUserId: Number(f.profe.user.id),
    })
    browserSession = ayudante

    const response = await get()
    expect(response.status).toBe(200)
    expect(await response.json()).toEqual({ classrooms: [] })
  })

  it('answers 401 in JSON, not a redirect, to a script with no header', async () => {
    await fixture()
    const response = await get()
    expect(response.status).toBe(401)
    expect((await response.json()).error).toContain('Authorization')
  })
})
