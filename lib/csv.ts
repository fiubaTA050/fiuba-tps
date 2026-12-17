import { toArgentinaIso } from '@/lib/dates'
import type { CheckpointGrades } from '@/lib/data/grades'
import type { GroupAssignmentAcceptances } from '@/lib/data/groups'
import type { AssignmentAcceptances } from '@/lib/data/invitations'
import type { RepositorySnapshot } from '@/lib/github/repositories'

/**
 * Ruby's CSV with `force_quotes: true`, so a padrón that starts with a zero
 * survives the trip through a spreadsheet and a name with a comma does not
 * split.
 */
export function toCsv(rows: string[][]): string {
  return rows.map((row) => row.map(quote).join(',')).join('\n') + '\n'
}

/** RFC 4180 quoting, after defusing formulas */
function quote(value: string): string {
  return `"${defuse(value).replaceAll('"', '""')}"`
}

/**
 * A field a spreadsheet would run as a formula gets a leading `'`, which
 * Sheets and Excel read as "this is text" — OWASP's fix for CSV injection.
 * Quoting alone does not stop it. Team names are what students type, and
 * these files are pasted into the cátedra's spreadsheet, where
 * `=IMPORTDATA("https://…?"&A2)` would send its cells away. Nothing these
 * exports write starts with these characters legitimately: no number in them
 * is negative.
 */
function defuse(value: string): string {
  return /^[=+\-@\t\r]/.test(value) ? `'${value}` : value
}

/**
 * The teams of a group assignment, one row per member.
 *
 * The columns are named after the live site's "Download grades" export of a
 * group assignment, without the grading ones: `group_name`, `roster_identifier`,
 * `github_username`, `student_repository_name`, `student_repository_url`. Like
 * that export, the students on no team are rows too, with an empty team, so
 * the file is the whole roster. A team with no members is one row with empty
 * member columns, and a repository that does not exist yet or is unreachable
 * on GitHub leaves its two columns empty.
 */
export function teamsCsv(
  acceptances: Pick<GroupAssignmentAcceptances, 'teams' | 'studentsNotOnTeam' | 'identifiers'>,
  snapshots: Map<number, RepositorySnapshot>,
): string {
  const rows = [
    [
      'group_name',
      'roster_identifier',
      'github_username',
      'student_repository_name',
      'student_repository_url',
    ],
  ]

  for (const team of acceptances.teams) {
    const repoColumns = repositoryColumns(team.repoId, snapshots)

    if (team.members.length === 0) rows.push([team.title, '', '', ...repoColumns])

    for (const member of team.members) {
      rows.push([
        team.title,
        acceptances.identifiers.get(member.userId) ?? '',
        member.githubLogin ?? '',
        ...repoColumns,
      ])
    }
  }

  for (const student of acceptances.studentsNotOnTeam) {
    rows.push(['', student.identifier, student.githubLogin ?? '', '', ''])
  }

  return toCsv(rows)
}

/**
 * The students of an individual assignment: `teamsCsv` without `group_name`,
 * as the live site's individual export leaves it out. The roster comes first,
 * in the dashboard's order, students who never joined included; then the
 * accounts that accepted without claiming a roster entry, with no identifier.
 */
export function studentsCsv(
  acceptances: Pick<AssignmentAcceptances, 'entries' | 'unlinkedAccounts'>,
  snapshots: Map<number, RepositorySnapshot>,
): string {
  return toCsv([
    ['roster_identifier', 'github_username', 'student_repository_name', 'student_repository_url'],
    ...acceptances.entries.map((entry) => [
      entry.identifier,
      entry.githubLogin ?? '',
      ...repositoryColumns(entry.repoId, snapshots),
    ]),
    ...acceptances.unlinkedAccounts.map((account) => [
      '',
      account.githubLogin ?? '',
      ...repositoryColumns(account.repoId, snapshots),
    ]),
  ])
}

/** Name and URL, empty while the repository does not exist or is unreachable */
function repositoryColumns(
  repoId: number | null,
  snapshots: Map<number, RepositorySnapshot>,
): [string, string] {
  const repo = repoId === null ? undefined : snapshots.get(repoId)
  return [repo?.fullName.split('/')[1] ?? '', repo?.htmlUrl ?? '']
}

/** One student of the grades export, whatever the kind of assignment */
export type GradeStudent = {
  identifier: string
  githubLogin: string | null
  /** Empty on an individual assignment and for a student on no team */
  groupName: string
  /** The repository the student hands in through: their own or their team's */
  repoId: number | null
}

/** The students of an individual assignment in `studentsCsv`'s order */
export function individualGradeStudents(
  acceptances: Pick<AssignmentAcceptances, 'entries' | 'unlinkedAccounts'>,
): GradeStudent[] {
  return [
    ...acceptances.entries.map((entry) => ({
      identifier: entry.identifier,
      githubLogin: entry.githubLogin,
      groupName: '',
      repoId: entry.repoId,
    })),
    ...acceptances.unlinkedAccounts.map((account) => ({
      identifier: '',
      githubLogin: account.githubLogin,
      groupName: '',
      repoId: account.repoId,
    })),
  ]
}

/**
 * The members of a group assignment in `teamsCsv`'s order, each carrying the
 * team's repository: every member gets the team's entrega. A team with no
 * members has nobody to grade and is left out, unlike `teamsCsv`.
 */
export function groupGradeStudents(
  acceptances: Pick<GroupAssignmentAcceptances, 'teams' | 'studentsNotOnTeam' | 'identifiers'>,
): GradeStudent[] {
  return [
    ...acceptances.teams.flatMap((team) =>
      team.members.map((member) => ({
        identifier: acceptances.identifiers.get(member.userId) ?? '',
        githubLogin: member.githubLogin,
        groupName: team.title,
        repoId: team.repoId,
      })),
    ),
    ...acceptances.studentsNotOnTeam.map((student) => ({
      identifier: student.identifier,
      githubLogin: student.githubLogin,
      groupName: '',
      repoId: null,
    })),
  ]
}

const DAY_MS = 24 * 60 * 60 * 1000

/**
 * The grades export, long format: one row per student × entrega, so a
 * spreadsheet pivots it however the cátedra grades. A student with no
 * submission is still a row, with the submission columns empty, and an
 * assignment with no entregas gives one row per student with every entrega
 * column empty — the file is always the whole roster.
 *
 * Dates are ISO 8601 at −03:00, numbers use a decimal point, booleans are
 * `true`/`false`. `days_late` reads against the deadline, never against
 * `closed_at`, which is the teacher's manual close (see docs/entregas.md).
 */
export function gradesCsv(
  students: GradeStudent[],
  snapshots: Map<number, RepositorySnapshot>,
  checkpoints: CheckpointGrades[],
): string {
  const rows = [
    [
      'roster_identifier',
      'github_username',
      'group_name',
      'student_repository_url',
      'checkpoint',
      'deadline_at',
      'closed_at',
      'submitted_at',
      'sha',
      'days_late',
      'late_justified',
      'extension_until',
      'autograder_status',
      'score',
      'max_score',
      'tests_passed',
      'tests_total',
      'results_published',
      'has_feedback',
    ],
  ]

  for (const student of students) {
    const repo = student.repoId === null ? undefined : snapshots.get(student.repoId)
    const studentColumns = [
      student.identifier,
      student.githubLogin ?? '',
      student.groupName,
      repo?.htmlUrl ?? '',
    ]

    if (checkpoints.length === 0) {
      rows.push([...studentColumns, ...Array<string>(15).fill('')])
      continue
    }

    for (const checkpoint of checkpoints) {
      const grade = student.repoId === null ? undefined : checkpoint.byRepoId.get(student.repoId)
      const exemptUntil =
        student.repoId === null ? undefined : checkpoint.exemptUntil.get(student.repoId)

      rows.push([
        ...studentColumns,
        checkpoint.title ?? '',
        date(checkpoint.deadlineAt),
        date(checkpoint.closedAt),
        date(grade?.submittedAt ?? null),
        grade?.sha ?? '',
        grade ? daysLate(grade.submittedAt, checkpoint.deadlineAt) : '',
        grade ? String(grade.lateJustified) : '',
        date(exemptUntil ?? null),
        grade?.autograderStatus ?? '',
        num(grade?.score),
        num(grade?.maxScore),
        num(grade?.testsPassed),
        num(grade?.testsTotal),
        String(checkpoint.resultsPublishedAt !== null),
        grade ? String(grade.hasFeedback) : '',
      ])
    }
  }

  return toCsv(rows)
}

function date(value: Date | null): string {
  return value ? toArgentinaIso(value) : ''
}

function num(value: number | null | undefined): string {
  return value === null || value === undefined ? '' : String(value)
}

/**
 * Unrounded: how to round is part of the cátedra's lateness policy, which
 * lives in the spreadsheet (ROUNDUP), so this only measures. 0 when on time or
 * with no deadline. Ten decimals rather than `String(days)`, which writes a
 * few milliseconds late as `1.1574074074074074e-8`: ten keep one millisecond
 * (1.16e-8 days) above zero, and the trailing zeros go so 2 days reads `2`.
 */
function daysLate(submittedAt: Date, deadlineAt: Date | null): string {
  if (!deadlineAt) return '0'
  const lateMs = Math.max(0, submittedAt.getTime() - deadlineAt.getTime())
  return (lateMs / DAY_MS).toFixed(10).replace(/\.?0+$/, '')
}
