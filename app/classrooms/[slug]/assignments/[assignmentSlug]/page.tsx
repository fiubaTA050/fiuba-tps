import { notFound, redirect } from 'next/navigation'

import { auth } from '@/auth'
import { AssignmentHeader } from '@/components/AssignmentHeader'
import { Breadcrumb } from '@/components/Breadcrumb'
import { StatTiles } from '@/components/StatTiles'
import { findAssignment } from '@/lib/data/assignments'
import { listAssignmentAcceptances } from '@/lib/data/invitations'
import { currentInstallationId, findClassroomInstallation } from '@/lib/data/organizations'
import { listUnlinkedEntries } from '@/lib/data/rosters'
import { listAssignmentSubmissions } from '@/lib/data/submissions'
import { findRepositoryById, listRepositorySnapshots } from '@/lib/github/repositories'
import { isUsableSession } from '@/lib/session'
import { baseUrl, invitationUrl } from '@/lib/url'

import { AcceptanceList } from './AcceptanceList'

export const dynamic = 'force-dynamic'

/**
 * Port of assignments#show: the invitation link, the counters, and below them
 * one row per student with their repository.
 *
 * The original keyed that list off `assignment_repos`; here it comes from
 * `invite_statuses`, which is where an acceptance lands before any repository
 * exists. See lib/data/invitations.ts.
 *
 * The frame is the breadcrumb alone, not ClassroomShell: the live
 * classroom.github.com drops the tab bar on this screen, the same as on the
 * new-assignment one — an assignment is a step away from the classroom rather
 * than one of its tabs.
 */
export default async function AssignmentPage(
  props: PageProps<'/classrooms/[slug]/assignments/[assignmentSlug]'>,
) {
  const session = await auth()
  if (!isUsableSession(session)) redirect('/')

  const { slug, assignmentSlug } = await props.params

  // A teaching assistant reads this dashboard too, narrowed to the padrones
  // allocated to them: `allowAssistant` is the opt-in of every reader they may
  // reach (docs/teaching-assistants.md). The rest stay teacher-only and come
  // back null for them — the dialogs to link an account.
  const access = { allowAssistant: true }
  const [classroom, assignment, acceptances, unlinkedEntries, submissions] =
    await Promise.all([
    findClassroomInstallation(session, slug, access),
    findAssignment(session, slug, assignmentSlug, access),
    listAssignmentAcceptances(session, slug, assignmentSlug, access),
    // What the "Link to student" dialog offers. Fetched with the rest rather
    // than when the dialog opens, the way the live site does it: the list is
    // small, and the page is force-dynamic so it is as fresh as the rows.
    listUnlinkedEntries(session, slug),
    // Every entrega's current confirmed submission, per repo — an empty
    // `checkpoints` array means the teacher hasn't opened entregas, which
    // every row below reads correctly as "sin confirmar" without a special
    // case here.
    listAssignmentSubmissions(session, slug, assignmentSlug, 'individual', access),
  ])

  if (!classroom || !assignment || !acceptances || !submissions) notFound()

  // flash[:success]: only right after creating or saving, not on every later visit
  const searchParams = await props.searchParams
  const justCreated = searchParams.created === '1'
  const justUpdated = searchParams.updated === '1'

  // InvitationHelper#invitation_url, without the short_key branch
  const inviteUrl = invitationUrl(await baseUrl(), 'assignment', assignment)

  // AssignmentInvitation#enabled?
  const invitationsEnabled = assignment.invitationsEnabled && !classroom.archivedAt

  const repoIds = [...acceptances.entries, ...acceptances.unlinkedAccounts]
    .map((row) => row.repoId)
    .filter((id): id is number => id !== null)

  // DA-2: only the ids are stored, everything shown about a repository is read
  // from GitHub here.
  const readGitHub = (installationId: number) =>
    Promise.all([
      assignment.starterCodeRepoId === null
        ? null
        : findRepositoryById(installationId, assignment.starterCodeRepoId),
      listRepositorySnapshots(
        installationId,
        repoIds,
        // A repo generated from a template is born with one commit; one
        // created empty, with none
        assignment.starterCodeRepoId === null ? 0 : 1,
      ),
    ])

  // The reads go out against the stored installation at the same time as the
  // check that it is still the right one, instead of queueing behind it: they
  // need the installation and nothing else about the organization.
  const [installationId, reads] = await Promise.all([
    currentInstallationId(session, classroom),
    readGitHub(classroom.installationId),
  ])

  // A reinstall issues a new installation id, so those reads went out against a
  // dead one. Rare — and `currentInstallationId` has already written the new id
  // back, so the next visit takes the fast path.
  const [starterCode, snapshots] =
    installationId !== null && installationId !== classroom.installationId
      ? await readGitHub(installationId)
      : reads

  // The overview tile counts a repo once it confirmed *any* entrega, whatever
  // tab the dashboard below happens to have open — each checkpoint's own tab
  // carries its own count (AssignmentRepoList).
  const confirmedRepoIds = new Set(submissions.checkpoints.flatMap((c) => [...c.byRepoId.keys()]))
  const submitted = repoIds.filter((id) => confirmedRepoIds.has(id)).length
  const students = acceptances.entries.length + acceptances.unlinkedAccounts.length

  // The live "Passed students". A repo passes when it passed every entrega
  // that has an autograder — with a single one, the common case, simply that
  // one. An entrega not graded yet is not passed, so on TP2 the count only
  // climbs once the last part is graded, which is what "passed the TP" means.
  // It failed once any of them came back failing; everyone else is not graded
  // yet and stays off the bar's red (StatTiles).
  const autograded = submissions.checkpoints.filter((c) => c.autograded)
  const passed = repoIds.filter((id) =>
    autograded.every((c) => c.byRepoId.get(id)?.passed === true),
  ).length
  const failed = repoIds.filter((id) =>
    autograded.some((c) => c.byRepoId.get(id)?.passed === false),
  ).length

  return (
    <>
      <Breadcrumb
        items={[
          { label: 'Classrooms', href: '/classrooms' },
          { label: classroom.title, href: `/classrooms/${classroom.slug}` },
          {
            label: assignment.title,
            href: `/classrooms/${classroom.slug}/assignments/${assignment.slug}`,
          },
        ]}
      />

      <div className="container-xl p-responsive">
        {justCreated && (
          <div className="flash flash-success mt-4">
            Trabajo práctico creado. Compartí el link de invitación con los alumnos.
          </div>
        )}

        {/* flash[:success] = "Assignment \"...\" is being updated" */}
        {justUpdated && <div className="flash flash-success mt-4">Trabajo práctico actualizado.</div>}

        <AssignmentHeader
          title={assignment.title}
          group={false}
          active={assignment.invitationsEnabled}
          starterCodeRepoId={assignment.starterCodeRepoId}
          starterCode={starterCode}
          editHref={`/classrooms/${classroom.slug}/assignments/${assignment.slug}/edit`}
          downloadHref={`/classrooms/${classroom.slug}/assignments/${assignment.slug}/csv`}
          gradesHref={`/classrooms/${classroom.slug}/assignments/${assignment.slug}/grades.csv`}
          teacher={classroom.role === 'teacher'}
          invitationUrl={inviteUrl}
          invitationsEnabled={invitationsEnabled}
          disabledReason={
            invitationsEnabled
              ? null
              : // The two reasons of
                // AssignmentInvitation#reason_for_disabled_invitations
                classroom.archivedAt
                ? 'El link está deshabilitado porque el classroom está archivado.'
                : 'El link está deshabilitado: este trabajo práctico no acepta invitaciones.'
          }
        />

        <h2 className="mb-2">Detalle del trabajo práctico</h2>

        {/* The live "Students total", "Accepted assignments", "Assignment
            submissions" and "Passed students" — the third redefined here as
            confirmations, not commits, now that entregas exist. The fourth
            only where an entrega has an autograder: without one it would be a
            permanent 0 that reads as everyone failing. */}
        <StatTiles
          tiles={[
            {
              label: 'Alumnos',
              total: students,
              parts: [
                // "the number of students on the classroom's roster"
                { value: acceptances.entries.length, label: 'en la lista' },
                // "GitHub accounts that have accepted the assignment and are
                // not associated with a roster identifier"
                { value: acceptances.unlinkedAccounts.length, label: 'agregados' },
              ],
            },
            {
              // "the number of accounts that have accepted this assignment"
              label: 'Trabajos prácticos aceptados',
              total: acceptances.acceptedCount,
              parts: [{ value: acceptances.acceptedCount, label: 'alumnos' }],
            },
            {
              // "the number of students that have submitted the assignment",
              // which here means a confirmed submission — see submissionLabel.
              // With no checkpoint opened yet, this legitimately reads 0/all:
              // nothing can be confirmed without one.
              label: 'Entregas',
              total: acceptances.acceptedCount,
              parts: [
                { value: submitted, label: 'confirmaron' },
                { value: acceptances.acceptedCount - submitted, label: 'sin confirmar' },
              ],
            },
            ...(autograded.length === 0
              ? []
              : [
                  {
                    label: 'Alumnos aprobados',
                    progress: {
                      value: passed,
                      failed,
                      of: acceptances.acceptedCount,
                      label: 'aprobados',
                    },
                  },
                ]),
          ]}
        />

        <AcceptanceList
          acceptances={acceptances}
          assignmentTitle={assignment.title}
          snapshots={snapshots}
          submissions={submissions}
          classroomSlug={classroom.slug}
          assignmentSlug={assignment.slug}
          unlinkedEntries={unlinkedEntries}
          // Allocating TAs is hidden on individual assignments for now: the
          // cátedra only splits group TPs between them. The data layer and
          // `AcceptanceList` still handle padrones, so showing it again is
          // passing `listAllocations(…, 'individual')` here — see
          // docs/teaching-assistants.md
          allocations={null}
          archived={classroom.archivedAt !== null}
          teacher={classroom.role === 'teacher'}
        />
      </div>
    </>
  )
}
