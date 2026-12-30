import type { ReactNode } from 'react'

export function LaunchFrame({
  children,
  home = false,
  setup = false,
}: {
  children: ReactNode
  home?: boolean
  setup?: boolean
}) {
  const frameClassName = [
    'project-launch-frame',
    home ? 'project-launch-frame-home' : '',
    setup ? 'project-launch-frame-setup' : '',
  ].filter(Boolean).join(' ')
  const launchClassName = [
    'project-launch',
    setup ? 'project-launch-setup' : '',
  ].filter(Boolean).join(' ')

  return (
    <main className={launchClassName}>
      <section className={frameClassName}>
        {children}
      </section>
      <footer className="project-launch-footer">
        <span>Private by design. Portable by default.</span>
        <nav aria-label="Project information">
          <a className="project-button project-button-secondary" href="/privacy/">
            Privacy
          </a>
          <a className="project-button project-button-secondary" href="/licenses/">
            Licenses
          </a>
          <a
            className="project-button project-button-secondary"
            href="https://github.com/zyfvhcfh87-rgb/Myrelith"
            rel="noreferrer"
            target="_blank"
          >
            GitHub
          </a>
        </nav>
      </footer>
    </main>
  )
}

export interface EditorEntryProps {
  editorLoading: boolean
  editorReady: boolean
  editorLoadError: string | null
  onEnterEditor(action: () => Promise<unknown>): void
}

export function EditorLoadNotice({
  message,
}: {
  message: string
}) {
  return (
    <div className="project-launch-error project-editor-load-error" role="alert">
      <span>{message}</span>
      <div className="project-editor-load-actions">
        <button type="button" onClick={() => window.location.reload()}>Reload Myrelith</button>
      </div>
    </div>
  )
}
