import { readTitleDefinition, TITLE_LIMITS, type TitleDefinition, type TitleDefinitionResult } from './titleElements'
import { freeze } from 'immer'

const immutable = new WeakSet<object>()
const definitions = new WeakMap<TitleDefinition, TitleDefinitionResult>()

/** Frozen outer objects alone do not protect their nested element payloads. */
export function isImmutableTitleDefinition(value: TitleDefinition): boolean {
  if (value === null || typeof value !== 'object') return false
  if (immutable.has(value)) return true
  let entries = 0
  const visit = (value: unknown, depth: number): boolean => {
    if (depth > TITLE_LIMITS.jsonDepth) return false
    if (value === null || typeof value !== 'object') return true
    if (!Object.isFrozen(value)) return false
    const keys = Reflect.ownKeys(value)
    entries += keys.length
    if (entries > TITLE_LIMITS.jsonEntries) return false
    return keys.every((key) => {
      const descriptor = Object.getOwnPropertyDescriptor(value, key)
      return descriptor !== undefined && 'value' in descriptor && visit(descriptor.value, depth + 1)
    })
  }
  if (!visit(value, 0)) return false
  immutable.add(value)
  return true
}

/** Mutable parser/test/worker inputs are revalidated on every call. */
export function readTitleDefinitionCached(value: TitleDefinition): TitleDefinitionResult {
  const cached = definitions.get(value)
  if (cached) return cached
  const result = readTitleDefinition(value)
  if (isImmutableTitleDefinition(value)) definitions.set(value, freeze(result, true))
  return result
}

/**
 * Revalidate a mutable input against a frozen, fully parsed current definition.
 * Current definitions have exact fields and no lossy normalization. Walk only
 * the bounded snapshot, rejecting extra/hidden keys, prototypes and accessors
 * without invoking user code. No mutable input enters the global cache.
 */
export function matchesTitleSnapshot(value: unknown, snapshot: unknown): boolean {
  if (Object.is(value, snapshot)) return true
  if (value === null || typeof value !== 'object' || snapshot === null || typeof snapshot !== 'object') return false
  if (Array.isArray(value) !== Array.isArray(snapshot)
    || Object.getPrototypeOf(value) !== Object.getPrototypeOf(snapshot)) return false
  const keys = Reflect.ownKeys(snapshot)
  if (Reflect.ownKeys(value).length !== keys.length) return false
  for (const key of keys) {
    const field = Object.getOwnPropertyDescriptor(value, key)
    if (!field || !('value' in field) || field.enumerable !== (key !== 'length')
      || !matchesTitleSnapshot(field.value, Reflect.get(snapshot, key))) return false
  }
  return true
}
