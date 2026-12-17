import { readFileSync } from 'node:fs'
import { join } from 'node:path'

/**
 * Holds docs/openapi.json to what the routes really answer. The route tests
 * send every response through `matchesSpec`, so a route that changes shape,
 * status or CSV columns without the spec fails its own test.
 *
 * A validator for the slice of JSON Schema the spec uses — $ref, type,
 * enum, const, required, properties, additionalProperties, items, oneOf,
 * pattern, format date-time — rather than a dependency for five routes.
 */

type Schema = Record<string, unknown>

export const spec = JSON.parse(readFileSync(join(process.cwd(), 'docs/openapi.json'), 'utf8')) as {
  paths: Record<string, Record<string, { responses: Record<string, Schema>; requestBody?: Schema }>>
  components: Record<string, Record<string, Schema>>
}

/** Follows `#/components/...` refs, which is the only kind the spec uses */
export function deref(node: Schema): Schema {
  const ref = node.$ref
  if (typeof ref !== 'string') return node
  const [, , group, name] = ref.split('/')
  const target = spec.components[group]?.[name]
  if (!target) throw new Error(`Unresolved $ref ${ref}`)
  return deref(target)
}

function typeOf(value: unknown): string {
  if (value === null) return 'null'
  if (Array.isArray(value)) return 'array'
  if (typeof value === 'number') return Number.isInteger(value) ? 'integer' : 'number'
  return typeof value
}

/** Every way `value` breaks `schema`, as `path: reason`; empty when it fits */
export function validate(value: unknown, schema: Schema, path = '$'): string[] {
  const s = deref(schema)

  if (Array.isArray(s.oneOf)) {
    const fits = (s.oneOf as Schema[]).filter((option) => validate(value, option, path).length === 0)
    return fits.length === 1 ? [] : [`${path}: matches ${fits.length} of oneOf, not 1`]
  }
  if ('const' in s && value !== s.const) return [`${path}: is not ${JSON.stringify(s.const)}`]
  if (Array.isArray(s.enum) && !s.enum.includes(value)) {
    return [`${path}: ${JSON.stringify(value)} is not one of ${JSON.stringify(s.enum)}`]
  }

  if (s.type !== undefined) {
    const allowed = Array.isArray(s.type) ? (s.type as string[]) : [s.type as string]
    const actual = typeOf(value)
    // An integer is also a number
    if (!allowed.includes(actual) && !(actual === 'integer' && allowed.includes('number'))) {
      return [`${path}: is ${actual}, expected ${allowed.join(' | ')}`]
    }
  }

  const errors: string[] = []

  if (typeof value === 'string') {
    if (typeof s.pattern === 'string' && !new RegExp(s.pattern).test(value)) {
      errors.push(`${path}: ${JSON.stringify(value)} does not match ${s.pattern}`)
    }
    if (s.format === 'date-time' && Number.isNaN(Date.parse(value))) {
      errors.push(`${path}: ${JSON.stringify(value)} is not a date-time`)
    }
  }

  if (Array.isArray(value) && s.items) {
    value.forEach((item, i) => errors.push(...validate(item, s.items as Schema, `${path}[${i}]`)))
  }

  if (typeOf(value) === 'object') {
    const object = value as Record<string, unknown>
    const properties = (s.properties ?? {}) as Record<string, Schema>
    for (const key of (s.required ?? []) as string[]) {
      if (!(key in object)) errors.push(`${path}: missing ${key}`)
    }
    for (const [key, child] of Object.entries(object)) {
      if (properties[key]) errors.push(...validate(child, properties[key], `${path}.${key}`))
      else if (s.additionalProperties === false) errors.push(`${path}: ${key} is not in the spec`)
    }
  }

  return errors
}

/**
 * Throws unless the response is one the spec documents for this operation:
 * its status, its content type, and its body — a JSON body against its
 * schema, a CSV's header line against `x-columns`.
 */
export async function matchesSpec(path: string, method: string, response: Response): Promise<void> {
  const operation = spec.paths[path]?.[method]
  if (!operation) throw new Error(`${method.toUpperCase()} ${path} is not in docs/openapi.json`)

  const documented = operation.responses[String(response.status)]
  if (!documented) {
    throw new Error(`${method.toUpperCase()} ${path} answered ${response.status}, which docs/openapi.json does not document`)
  }

  const content = deref(documented).content as Record<string, Schema> | undefined
  const where = `${method.toUpperCase()} ${path} ${response.status}`
  if (!content) return

  const type = response.headers.get('content-type')?.split(';')[0].trim() ?? ''
  const media = content[type]
  if (!media) throw new Error(`${where}: content type ${type} is not documented`)

  const body = await response.clone().text()

  if (type === 'application/json') {
    const errors = validate(JSON.parse(body), media.schema as Schema)
    if (errors.length > 0) throw new Error(`${where} does not match docs/openapi.json:\n${errors.join('\n')}`)
  }

  if (type === 'text/csv') {
    const expected = (media['x-columns'] as string[]).map((column) => `"${column}"`).join(',')
    const header = body.split('\n')[0]
    if (header !== expected) {
      throw new Error(`${where}: CSV header is\n${header}\nbut docs/openapi.json says\n${expected}`)
    }
  }
}

/** The route, with every response it gives checked against the spec */
export function checkedRoute<A extends unknown[]>(
  path: string,
  method: string,
  route: (...args: A) => Promise<Response>,
): (...args: A) => Promise<Response> {
  return async (...args) => {
    const response = await route(...args)
    await matchesSpec(path, method, response)
    return response
  }
}
