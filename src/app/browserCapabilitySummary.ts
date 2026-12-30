/** Presence only. Codec support, storage access and worker rendering need live probes. */
interface CapabilityHost {
  readonly showOpenFilePicker?: unknown
  readonly showSaveFilePicker?: unknown
  readonly showDirectoryPicker?: unknown
  readonly navigator?: { readonly storage?: { readonly getDirectory?: unknown } }
  readonly VideoDecoder?: unknown
  readonly VideoEncoder?: unknown
  readonly AudioDecoder?: unknown
  readonly AudioEncoder?: unknown
  readonly VideoFrame?: unknown
  readonly AudioData?: unknown
  readonly OffscreenCanvas?: unknown
  readonly WebGL2RenderingContext?: unknown
}

export function browserCapabilitySummary(host: CapabilityHost) {
  return {
    openFilePicker: typeof host.showOpenFilePicker === 'function',
    saveFilePicker: typeof host.showSaveFilePicker === 'function',
    directoryPicker: typeof host.showDirectoryPicker === 'function',
    storageDirectory: typeof host.navigator?.storage?.getDirectory === 'function',
    webCodecsConstructors: [
      host.VideoDecoder, host.VideoEncoder, host.AudioDecoder, host.AudioEncoder,
      host.VideoFrame, host.AudioData,
    ].every((value) => typeof value === 'function'),
    offscreenCanvas: typeof host.OffscreenCanvas === 'function',
    // This constructor says nothing about the render worker's actual context.
    webgl2Constructor: typeof host.WebGL2RenderingContext === 'function',
  }
}
