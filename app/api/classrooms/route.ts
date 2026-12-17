import { teachingClassroomsExport } from '@/lib/grades-export'

/**
 * The classrooms the caller teaches, for the cátedra's grades spreadsheet —
 * by browser or by API key, see `teachingClassroomsExport`
 */
export async function GET(request: Request) {
  return teachingClassroomsExport(request)
}
