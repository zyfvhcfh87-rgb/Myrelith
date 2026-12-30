import type {
  PluginEffectBridgeHandler,
  PluginEffectBridgeHandlerRequest,
  PluginEffectBridgeHandlerResult,
} from '../../workers/plugin-effect-bridge-protocol'
import type {
  PluginDescriptorMigrationActionPreflightRequest,
  PluginDescriptorMigrationActionSession,
  PluginExportPreflightRequest,
} from '../pluginRuntimeController'
import { returnOrCloseSession } from '../pluginControllerShared'
import type { PluginCompositionController } from '../pluginCompositionController'
import { PluginAppControllerError, type PluginExportCompositionPort } from './contracts'

interface PluginRuntimePortDependencies {
  composition: PluginCompositionController
  assertOpen(): void
  isClosed(): boolean
  readMutationEpoch(): number
  trackOperation<T>(
    signal: AbortSignal | undefined,
    task: (signal: AbortSignal, epoch: number) => Promise<T>,
  ): Promise<T>
}

export function createRuntimePorts({
  composition,
  assertOpen,
  isClosed,
  readMutationEpoch,
  trackOperation,
}: PluginRuntimePortDependencies) {
  const appEffectBridgeHandler: PluginEffectBridgeHandler = Object.freeze({
    async apply(
      request: PluginEffectBridgeHandlerRequest,
      signal: AbortSignal,
    ): Promise<PluginEffectBridgeHandlerResult> {
      if (isClosed()) return Object.freeze({ status: 'bypassed' })
      const expectedMutationEpoch = readMutationEpoch()
      return trackOperation(signal, async (ownedSignal) => {
        const result = await composition.getEffectBridgeHandler().apply(request, ownedSignal)
        if (result.status !== 'applied') return result
        if (isClosed() || expectedMutationEpoch !== readMutationEpoch() || ownedSignal.aborted) {
          if (result.rgbaBytes.byteLength > 0) result.rgbaBytes.fill(0)
          return Object.freeze({ status: 'bypassed' })
        }
        return result
      })
    },
  })

  const exportPort: PluginExportCompositionPort = Object.freeze({
    async getDeclarationCatalog(signal?: AbortSignal) {
      return trackOperation(signal, async (ownedSignal) => {
        assertOpen()
        const expectedMutationEpoch = readMutationEpoch()
        const catalog = await composition.getDeclarationCatalog(ownedSignal)
        assertOpen()
        if (expectedMutationEpoch !== readMutationEpoch() || ownedSignal.aborted) {
          throw new PluginAppControllerError(
            'stale-operation',
            'Plugin management changed while the export catalog was loading',
          )
        }
        return catalog
      })
    },
    async preflightExport(request: PluginExportPreflightRequest, signal?: AbortSignal) {
      return trackOperation(signal, async (ownedSignal) => {
        assertOpen()
        const expectedMutationEpoch = readMutationEpoch()
        const session = await composition.preflightExport(request, ownedSignal)
        return returnOrCloseSession(session, () => {
          assertOpen()
          if (expectedMutationEpoch !== readMutationEpoch() || ownedSignal.aborted) {
            throw new PluginAppControllerError(
              'stale-operation',
              'Plugin management changed during export preflight',
            )
          }
        }, 'stale-plugin-app', 'Plugin export preflight and app cleanup both failed')
      })
    },
  })

  const preflightDescriptorMigrationAction = async (
    request: PluginDescriptorMigrationActionPreflightRequest,
    signal?: AbortSignal,
  ): Promise<PluginDescriptorMigrationActionSession> => trackOperation(
    signal,
    async (ownedSignal) => {
      assertOpen()
      const expectedMutationEpoch = readMutationEpoch()
      const session = await composition.preflightDescriptorMigrationAction(request, ownedSignal)
      return returnOrCloseSession(session, () => {
        assertOpen()
        if (expectedMutationEpoch !== readMutationEpoch() || ownedSignal.aborted) {
          throw new PluginAppControllerError(
            'stale-operation',
            'Plugin management changed during descriptor migration preflight',
          )
        }
      }, 'stale-plugin-app', 'Plugin migration preflight and app cleanup both failed')
    },
  )

  return { appEffectBridgeHandler, exportPort, preflightDescriptorMigrationAction }
}
