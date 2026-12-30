/// <reference types="node" />

import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, test } from 'vitest'

const styles = join('src', 'app', 'styles')
const tokens = join(styles, 'tokens.css')
const files = [styles, join('src', 'ui')].flatMap((dir) =>
  readdirSync(dir, { recursive: true, encoding: 'utf8' })
    .filter((name) => name.endsWith('.css'))
    .map((name) => join(dir, name)),
)

function readCss(file: string): string {
  return readFileSync(file, 'utf8').replace(/\/\*[\s\S]*?\*\//g, '')
}

function declarations(css: string): Set<string> {
  return new Set(Array.from(css.matchAll(/(--[\w-]+)\s*:/g), (match) => match[1]))
}

const sheets = files.map((file) => ({ file, css: readCss(file) }))
const root = declarations(readCss(tokens).match(/:root\s*\{([^}]*)\}/)?.[1] ?? '')

describe('Soft Studio CSS tokens', () => {
  test('the common entry owns the palette once, before the launcher and lazy editor', () => {
    const entry = readFileSync(join('src', 'main.tsx'), 'utf8')
    expect(entry.match(/import ['"]\.\/app\/styles\/tokens\.css['"]/g)).toHaveLength(1)
    expect(entry.indexOf('tokens.css')).toBeLessThan(entry.indexOf('import App'))
    expect(entry).not.toContain('layout.css')
    for (const file of [...files, join('src', 'app', 'launcher.css'), join('src', 'app', 'layout.css')]) {
      expect(readCss(file), file).not.toContain('tokens.css')
    }
    expect(readFileSync(join('src', 'app', 'EditorShell.tsx'), 'utf8')).toContain("import './layout.css'")
    const required = [
      'bg-app', 'bg-canvas', 'bg-surface', 'bg-surface-alt', 'bg-elevated', 'bg-input',
      'bg-control', 'bg-control-hover', 'bg-control-active',
      'border-subtle', 'border-default', 'border-strong', 'border-focus',
      'text-primary', 'text-secondary', 'text-muted', 'text-disabled', 'text-on-accent',
      'accent-primary', 'accent-primary-hover', 'accent-primary-border', 'accent-soft',
      'accent-violet', 'status-ok', 'status-warn', 'status-danger', 'status-info',
      'radius-xs', 'radius-sm', 'radius-md', 'radius-lg', 'shadow-popover', 'shadow-dialog',
    ]
    expect(required.filter((name) => !root.has(`--${name}`))).toEqual([])
  })

  test('each variable resolves through the palette, a local declaration or a fallback', () => {
    const unresolved: string[] = []
    for (const { file, css } of sheets) {
      const local = declarations(css)
      for (const [, name, separator] of css.matchAll(/var\(\s*(--[\w-]+)\s*([,)])/g)) {
        if (separator !== ',' && !root.has(name) && !local.has(name)) {
          unresolved.push(`${file} uses ${name}`)
        }
      }
    }
    expect(unresolved).toEqual([])
  })

  test('limits literal colors outside the palette to data and drawing surfaces', () => {
    // Timeline swatches, grading wheels and SVG handles encode media or gesture state.
    const literals = sheets.flatMap(({ file, css }) => file === tokens
      ? []
      : css.match(/#(?:[\da-f]{3,4}|[\da-f]{6}|[\da-f]{8})\b/gi) ?? [])
    expect(literals.length).toBeLessThan(110)
  })
})
