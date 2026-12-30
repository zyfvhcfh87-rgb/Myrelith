import type { PluginPreparedExportPort } from '../../app/pluginPreparedExportOwner'

type ExportControllerModule = typeof import('../../app/exportController')
type ExportCapabilitiesModule =
  typeof import('../../app/exportCapabilitiesController')
export type ExportCapabilitySnapshot = Awaited<ReturnType<
  ExportCapabilitiesModule['getExportPresetCapabilities']
>>
export type ExportCapabilityResult = Awaited<ReturnType<
  ExportCapabilitiesModule['checkCurrentExportProfile']
>>
export type PluginPreparedExportSnapshot = ReturnType<
  PluginPreparedExportPort['getSnapshot']
>

let controllerPromise: Promise<ExportControllerModule> | null = null
let capabilitiesPromise: Promise<ExportCapabilitiesModule> | null = null
let preparedExportModulePromise: Promise<typeof import('../../app/pluginPreparedExportOwner')> | null = null

/** Capability code is also excluded from the initial editor bundle. */
export function loadExportCapabilities(): Promise<ExportCapabilitiesModule> {
  capabilitiesPromise ??= import('../../app/exportCapabilitiesController')
    .catch((cause) => {
      capabilitiesPromise = null
      throw cause
    })
  return capabilitiesPromise
}

export function loadPreparedExportPort(): Promise<PluginPreparedExportPort> {
  preparedExportModulePromise ??= import('../../app/pluginPreparedExportOwner')
    .catch((cause) => {
      preparedExportModulePromise = null
      throw cause
    })
  return preparedExportModulePromise.then(
    ({ getPluginPreparedExportPort }) => getPluginPreparedExportPort(),
  )
}

export function loadExportController(): Promise<ExportControllerModule> {
  controllerPromise ??= import('../../app/exportController').catch((cause) => {
    controllerPromise = null
    throw cause
  })
  return controllerPromise
}
