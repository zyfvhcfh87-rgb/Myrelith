/// <reference types="vitest/config" />
import { createHash } from 'node:crypto'
import { readdirSync, readFileSync } from 'node:fs'
import { join, relative, sep as pathSeparator } from 'node:path'
import { defineConfig, type Plugin } from 'vite'
import react from '@vitejs/plugin-react'

// Ship the URL list inside the worker so changes to any shell file trigger
// the browser's normal worker update check, even for unhashed public files.
function offlineShell(): Plugin {
  let publicDir: string
  return {
    name: 'myrelith-offline-shell',
    apply: 'build',
    configResolved(config) {
      publicDir = config.publicDir
    },
    generateBundle: {
      order: 'post',
      handler(_, bundle) {
        const files = new Map<string, string | Uint8Array>()
        for (const file of Object.values(bundle)) {
          if (file.fileName === 'index.html' || file.fileName.startsWith('assets/')) {
            files.set(file.fileName, file.type === 'chunk' ? file.code : file.source)
          }
        }
        if (!files.has('index.html')) this.error('Missing app shell')
        const resources = [
          'manifest.webmanifest', 'favicon.ico', 'favicon.png', 'apple-touch-icon.png',
          'icons.svg', 'legal.css', 'privacy/index.html', 'licenses/index.html',
        ]
        for (const directory of ['landing', 'speech-runtime']) {
          for (const entry of readdirSync(join(publicDir, directory), { withFileTypes: true, recursive: true })) {
            if (entry.isFile()) resources.push(relative(publicDir, join(entry.parentPath, entry.name)).replaceAll(pathSeparator, '/'))
          }
        }
        for (const name of resources) files.set(name, readFileSync(join(publicDir, name)))

        // Directory URLs avoid Pages redirects from /index.html. Integrity
        // checks reject mixed releases and HTML fallbacks for missing chunks.
        const precache = Object.fromEntries([...files.keys()].sort().map((name) => [
          '/' + name.replace(/(^|\/)index\.html$/, '$1'),
          'sha256-' + createHash('sha256').update(files.get(name)!).digest('base64'),
        ]))
        const template = readFileSync(join(publicDir, 'sw.js'), 'utf8')
        const version = createHash('sha256').update(template).update(JSON.stringify(precache)).digest('hex')
        this.emitFile({
          type: 'asset',
          fileName: 'sw.js',
          source: template.replace('__BUILD_HASH__', version)
            .replace('/* precache */ {}', () => JSON.stringify(precache, null, 2)),
        })
      },
    },
  }
}

// https://vite.dev/config/
export default defineConfig({
  plugins: [react(), offlineShell()],
  // Codec extensions must register against the same Mediabunny instance in
  // each realm. Module workers also need ES chunks for lazy decoder imports.
  resolve: {
    dedupe: ['mediabunny'],
  },
  worker: {
    format: 'es',
  },
  // External preview harnesses may assign an isolated port through PORT;
  // plain `npm run dev` keeps Vite's 5173 default. Ignore Playwright's
  // outputDir so Windows EBUSY locks on in-flight traces cannot crash the
  // watcher mid-suite.
  server: {
    port: Number(process.env.PORT) || 5173,
    watch: {
      ignored: ['**/.tmp/**'],
    },
  },
  test: {
    environment: 'jsdom',
    globals: true,
    setupFiles: ['./src/test/setup.ts'],
    include: ['src/**/*.{test,spec}.{ts,tsx}'],
    // The architecture guard uses the compiler parser directly. Keep the
    // compiler external so Vite does not transform its large CommonJS bundle.
    server: {
      deps: {
        external: ['typescript'],
      },
    },
  },
})
