import { takeOverProjectRecoveryOwnership } from '../app/projectPersistenceController'
import { useProjectSessionStore } from '../state/projectSessionStore'

export default function MultiTabConflictNotice() {
  const ownership = useProjectSessionStore((state) => state.recoveryOwnership)
  const message = useProjectSessionStore((state) => state.multiTabConflictMessage)
  const closing = useProjectSessionStore((state) => state.phase === 'closing')
  if (ownership !== 'conflict') return null

  return (
    <div className="multi-tab-conflict" role="alert">
      <span>
        {message ?? 'This project is open in another tab.'} Automatic recovery and live save
        are paused here. Close the other tab and retry, or use Save As to download a copy.
      </span>
      <button type="button" disabled={closing} onClick={takeOverProjectRecoveryOwnership}>
        Retry recovery
      </button>
    </div>
  )
}
