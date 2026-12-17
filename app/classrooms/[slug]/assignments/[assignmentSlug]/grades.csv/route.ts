import { gradesExport } from '@/lib/grades-export'

/** The grades export, by browser or by API key — see `gradesExport` */
export async function GET(
  request: Request,
  context: RouteContext<'/classrooms/[slug]/assignments/[assignmentSlug]/grades.csv'>,
) {
  const { slug, assignmentSlug } = await context.params
  return gradesExport(request, slug, assignmentSlug, 'individual')
}
