import { useEffect, useState } from 'react'
import { loadEditorShell } from '../app/editorModuleLoader'
import { useProjectSessionStore } from '../state/projectSessionStore'
import type { EditorEntryProps } from './projectLaunch/LaunchFrame'
import { HomeScreen } from './projectLaunch/HomeScreen'
import { NewProjectScreen } from './projectLaunch/NewProjectScreen'
import { ResumeProjectScreen } from './projectLaunch/ResumeProjectScreen'

export default function ProjectLaunch() {
  const screen = useProjectSessionStore((state) => state.screen)
  const hasResumeCandidate = useProjectSessionStore(
    (state) => state.candidate !== null,
  )
  const [editorLoading, setEditorLoading] = useState(false)
  const [editorReady, setEditorReady] = useState(false)
  const [editorLoadError, setEditorLoadError] = useState<string | null>(null)

  useEffect(() => {
    if (
      screen !== 'resume'
      || !hasResumeCandidate
      || editorReady
      || editorLoadError !== null
    ) return

    let active = true
    setEditorLoading(true)
    void loadEditorShell().then(
      () => {
        if (!active) return
        setEditorReady(true)
        setEditorLoading(false)
      },
      () => {
        if (!active) return
        setEditorLoading(false)
        setEditorLoadError(
          'The editing tools could not load. Your project has not been changed.',
        )
      },
    )
    return () => {
      active = false
      setEditorLoading(false)
    }
  }, [editorLoadError, editorReady, hasResumeCandidate, screen])

  const enterEditor = (action: () => Promise<unknown>): void => {
    if (editorReady) {
      void action()
      return
    }
    setEditorLoading(true)
    setEditorLoadError(null)
    void loadEditorShell().then(
      () => {
        setEditorReady(true)
        setEditorLoading(false)
        void action()
      },
      () => {
        setEditorLoading(false)
        setEditorLoadError(
          'The editing tools could not load. Your project has not been changed.',
        )
      },
    )
  }

  const entryProps: EditorEntryProps = {
    editorLoading,
    editorReady,
    editorLoadError,
    onEnterEditor: enterEditor,
  }
  if (screen === 'new-project') return <NewProjectScreen {...entryProps} />
  if (screen === 'resume') return <ResumeProjectScreen {...entryProps} />
  return <HomeScreen />
}
