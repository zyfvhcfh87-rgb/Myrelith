import { requestConfirm } from '../../app/confirmDialogController'
import { useState } from 'react'
import { Database, File, Key, ShieldCheck } from '@phosphor-icons/react'
import { clearDisposableLocalData } from '../../app/projectLibraryController'
import { useProjectLibraryStore } from '../../state/projectLibraryStore'
import { formatBytes } from './launchFormatting'

export function LocalStorageSummary() {
  const storage = useProjectLibraryStore((state) => state.storage)
  const recentCount = useProjectLibraryStore(
    (state) => state.recentProjects.length,
  )
  const recoveryCount = useProjectLibraryStore(
    (state) => state.recoveries.length,
  )
  const [clearing, setClearing] = useState(false)
  const hasDisposableData = storage.disposableBytes > 0
    || storage.disposableItemCount > 0
    || storage.error !== null

  const clearDisposable = async (): Promise<void> => {
    if (!hasDisposableData || clearing) return
    const confirmed = await requestConfirm({
      title: 'Clear disposable data?',
      message: `Clear ${formatBytes(storage.disposableBytes)} of disposable derived data? Only registered Myrelith cache or proxy data will be removed. Project files, recovery copies, remembered access, and source media will stay untouched.`,
      confirmLabel: 'Clear cache',
      tone: 'danger',
    })
    if (!confirmed) return
    setClearing(true)
    void clearDisposableLocalData().finally(() => setClearing(false))
  }

  return (
    <section className="project-storage" aria-labelledby="project-storage-title">
      <header>
        <div>
          <h3 id="project-storage-title">Local storage</h3>
          <p>Project files stay separate from browser recovery and cache.</p>
        </div>
        <strong>
          {storage.browserUsageBytes === null
            ? 'Browser estimate unavailable'
            : storage.browserQuotaBytes === null
              ? `${formatBytes(storage.browserUsageBytes)} used by this site`
              : `${formatBytes(storage.browserUsageBytes)} of ${formatBytes(storage.browserQuotaBytes)}`}
        </strong>
      </header>
      <dl className="project-storage-list">
        <div data-storage-kind="project-truth">
          <dt>
            <span className="project-storage-icon" aria-hidden="true">
              <File size={19} weight="regular" />
            </span>
            <span>Project files</span>
          </dt>
          <dd>Portable .myrelith · on your disk</dd>
        </div>
        <div data-storage-kind="recovery">
          <dt>
            <span className="project-storage-icon" aria-hidden="true">
              <ShieldCheck size={19} weight="regular" />
            </span>
            <span>Recovery</span>
          </dt>
          <dd>{recoveryCount} {recoveryCount === 1 ? 'copy' : 'copies'} · {formatBytes(storage.recoveryBytes)} protected</dd>
        </div>
        <div data-storage-kind="access">
          <dt>
            <span className="project-storage-icon" aria-hidden="true">
              <Key size={19} weight="regular" />
            </span>
            <span>Remembered access</span>
          </dt>
          <dd>{recentCount} project {recentCount === 1 ? 'shortcut' : 'shortcuts'} · files aren&apos;t copied</dd>
        </div>
        <div data-storage-kind="disposable">
          <dt>
            <span className="project-storage-icon" aria-hidden="true">
              <Database size={19} weight="regular" />
            </span>
            <span>Cache &amp; proxies</span>
          </dt>
          <dd>
            {formatBytes(storage.disposableBytes)} · {storage.disposableItemCount === 0
              ? 'empty'
              : `${storage.disposableItemCount} derived ${storage.disposableItemCount === 1 ? 'item' : 'items'}`}
          </dd>
          <button
            type="button"
            aria-label={clearing ? 'Clearing disposable data' : 'Clear disposable data'}
            disabled={!hasDisposableData || clearing}
            onClick={clearDisposable}
          >
            {clearing ? 'Clearing…' : 'Clear cache & proxies'}
          </button>
        </div>
      </dl>
      <p className="project-storage-note">
        Projects and source media stay on your device. Recovery copies contain no source media;
        cache and proxies are disposable.
      </p>
      {storage.error ? <p className="project-storage-error">{storage.error}</p> : null}
    </section>
  )
}
