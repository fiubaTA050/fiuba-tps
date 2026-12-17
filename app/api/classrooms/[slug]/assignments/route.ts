import { courseAssignmentsExport } from '@/lib/grades-export'

/**
 * The classroom's assignments and entregas, for the cátedra's grades
 * spreadsheet — by browser or by API key, see `courseAssignmentsExport`
 */
export async function GET(request: Request, context: RouteContext<'/api/classrooms/[slug]/assignments'>) {
  const { slug } = await context.params
  return courseAssignmentsExport(request, slug)
}
