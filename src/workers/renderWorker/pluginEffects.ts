import type { VideoEffectStageExecutor } from '../../pipeline/render'
import {
  PLUGIN_EFFECT_BRIDGE_PROTOCOL_VERSION,
  isPluginEffectBridgeHostMessage,
  zeroAttachedPluginEffectBuffer,
} from '../plugin-effect-bridge-protocol'
import type { RenderWorkerEnv } from './contracts'
import type { PendingPluginEffect } from './state'

/** One generation-checked RPC table per worker. */
export function createPluginEffects(env: RenderWorkerEnv, currentGeneration: () => number) {
  let nextPluginEffectRequestId = 1
  const pendingPluginEffects = new Map<number, PendingPluginEffect>()

  function cancelPendingPluginEffects(): void {
    for (const [effectRequestId, pending] of pendingPluginEffects) {
      env.post({
        type: 'pluginEffectCancel',
        protocolVersion: PLUGIN_EFFECT_BRIDGE_PROTOCOL_VERSION,
        generation: pending.generation,
        renderRequestId: pending.renderRequestId,
        effectRequestId,
      })
      pending.resolve({ status: 'bypassed' })
    }
    pendingPluginEffects.clear()
  }

  function takePluginEffectRequestId(): number {
    const requestId = nextPluginEffectRequestId
    if (!Number.isSafeInteger(requestId)) {
      throw new RangeError('Plugin effect request id overflow')
    }
    nextPluginEffectRequestId++
    return requestId
  }

  function handlePluginEffectHostMessage(value: unknown): void {
    const candidate = value && typeof value === 'object'
      ? value as { readonly effectRequestId?: unknown; readonly rgbaBytes?: unknown }
      : null
    const effectRequestId = candidate && Number.isSafeInteger(candidate.effectRequestId)
      ? Number(candidate.effectRequestId)
      : -1
    const pending = pendingPluginEffects.get(effectRequestId)
    const expectedByteLength = pending?.expectedByteLength ?? -1
    if (!isPluginEffectBridgeHostMessage(value, expectedByteLength)) {
      if (candidate?.rgbaBytes instanceof ArrayBuffer) {
        zeroAttachedPluginEffectBuffer(candidate.rgbaBytes)
      }
      if (pending) {
        pendingPluginEffects.delete(effectRequestId)
        pending.resolve({ status: 'bypassed' })
      }
      return
    }
    if (
      !pending
      || pending.generation !== value.generation
      || pending.renderRequestId !== value.renderRequestId
      || currentGeneration() !== pending.workerGeneration
    ) {
      if (value.type === 'pluginEffectApplied') {
        zeroAttachedPluginEffectBuffer(value.rgbaBytes)
      }
      return
    }
    pendingPluginEffects.delete(effectRequestId)
    if (value.type === 'pluginEffectBypassed') {
      pending.resolve({ status: 'bypassed' })
      return
    }
    pending.resolve({
      status: 'applied',
      rgba: new Uint8Array(value.rgbaBytes),
    })
  }

  function pluginEffectExecutor(
    renderGeneration: number,
    renderRequestId: number,
    workerGeneration: number,
  ): VideoEffectStageExecutor {
    return {
      bypassPolicy: 'allow',
      applyPluginEffect(request) {
        if (currentGeneration() !== workerGeneration) {
          if (request.rgba.byteLength > 0) request.rgba.fill(0)
          return Promise.resolve({ status: 'bypassed' })
        }
        const rgbaBytes = request.rgba.buffer
        if (
          !(rgbaBytes instanceof ArrayBuffer)
          || request.rgba.byteOffset !== 0
          || rgbaBytes.byteLength !== request.rgba.byteLength
        ) {
          request.rgba.fill(0)
          return Promise.resolve({ status: 'bypassed' })
        }
        const effectRequestId = takePluginEffectRequestId()
        return new Promise((resolve) => {
          pendingPluginEffects.set(effectRequestId, {
            generation: renderGeneration,
            workerGeneration,
            renderRequestId,
            expectedByteLength: request.rgba.byteLength,
            resolve,
          })
          env.post({
            type: 'pluginEffectApply',
            protocolVersion: PLUGIN_EFFECT_BRIDGE_PROTOCOL_VERSION,
            generation: renderGeneration,
            renderRequestId,
            effectRequestId,
            execution: request.execution,
            descriptorId: request.effect.id,
            timelineFrame: request.timelineFrame,
            frameRateNumerator: request.frameRate.num,
            frameRateDenominator: request.frameRate.den,
            width: request.width,
            height: request.height,
            stride: request.stride,
            rgbaBytes,
          }, [rgbaBytes])
        })
      },
    }
  }

  return { cancelPendingPluginEffects, handlePluginEffectHostMessage, pluginEffectExecutor }
}
