import { existsSync, readFileSync, readdirSync } from 'node:fs'
import { join, relative } from 'node:path'

import { describe, expect, it } from 'vitest'

import { deref, spec, validate } from './helpers/openapi'

/**
 * docs/openapi.json against the code, structurally. That each response
 * matches its schema is checked by the route tests themselves, through
 * `checkedRoute` (test/grades.test.ts, test/grading-routes.test.ts).
 */

const APP = join(process.cwd(), 'app')

/** `/api/classrooms/{slug}/assignments` → app/api/classrooms/[slug]/assignments/route.ts */
function routeFile(path: string): string {
  return join(APP, path.replace(/\{(\w+)\}/g, '[$1]'), 'route.ts')
}

function routeFiles(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const path = join(dir, entry.name)
    if (entry.isDirectory()) return routeFiles(path)
    return entry.name === 'route.ts' ? [path] : []
  })
}

/** A route a script reaches with an API key: it authenticates one, directly or through the export */
function takesApiKey(file: string): boolean {
  const source = readFileSync(file, 'utf8')
  return source.includes("from '@/lib/api-key-request'") || source.includes("from '@/lib/grades-export'")
}

describe('docs/openapi.json', () => {
  it('documents only routes that exist, with the methods they export', () => {
    for (const [path, operations] of Object.entries(spec.paths)) {
      const file = routeFile(path)
      expect(existsSync(file), `${path} has no ${relative(process.cwd(), file)}`).toBe(true)

      const source = readFileSync(file, 'utf8')
      for (const method of Object.keys(operations)) {
        expect(source, `${relative(process.cwd(), file)} does not export ${method.toUpperCase()}`).toMatch(
          new RegExp(`export async function ${method.toUpperCase()}\\b`),
        )
      }
    }
  })

  it('documents every route that takes an API key', () => {
    const documented = new Set(Object.keys(spec.paths).map(routeFile))
    const missing = routeFiles(APP)
      .filter(takesApiKey)
      .filter((file) => !documented.has(file))
      .map((file) => relative(process.cwd(), file))

    expect(missing).toEqual([])
  })

  it('resolves every $ref', () => {
    const refs: string[] = []
    const walk = (node: unknown) => {
      if (Array.isArray(node)) node.forEach(walk)
      else if (typeof node === 'object' && node !== null) {
        for (const [key, value] of Object.entries(node)) {
          if (key === '$ref' && typeof value === 'string') refs.push(value)
          else walk(value)
        }
      }
    }
    walk(spec)

    expect(refs.length).toBeGreaterThan(0)
    for (const ref of refs) expect(() => deref({ $ref: ref }), ref).not.toThrow()
  })

  it('names a scope on every operation, and only the two that exist', () => {
    for (const [path, operations] of Object.entries(spec.paths)) {
      for (const [method, operation] of Object.entries(operations)) {
        expect(['grades', 'grading'], `${method} ${path}`).toContain((operation as { 'x-scope'?: string })['x-scope'])
      }
    }
  })

  it('accepts the body the worker sends and refuses one with no status', () => {
    const body = deref(
      (spec.paths['/api/grading/lease/{id}/result'].post.requestBody!.content as Record<string, { schema: Record<string, unknown> }>)[
        'application/json'
      ].schema,
    )
    expect(
      validate(
        {
          status: 'succeeded',
          score: 7.5,
          output: 'Build OK',
          tests: [{ name: 'a', score: 5, max_score: 5, status: 'passed' }],
        },
        body,
      ),
    ).toEqual([])
    expect(validate({ score: 1 }, body)).toEqual(['$: missing status'])
  })
})
