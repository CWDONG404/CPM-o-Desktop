/** "embedding" surface strings (must mirror zh-CN/embedding.ts): the on-device Embedding model card under Settings › Search and the onboarding Embedding step. */
import type { embedding as zh } from '../zh-CN/embedding';
import type { Shape } from '../zh-CN';

export const embedding: Shape<typeof zh> = {
  card: {
    title: 'On-device Embedding model',
    intro:
      'Memory retrieval computes embeddings on this computer by default: text never leaves the machine and no API key is needed. The model is never downloaded automatically — click "Download" here (default model about 129 MB; it takes effect as soon as it finishes). Without it everything still works; memory retrieval just uses keyword full-text matching instead of semantic recall.',
    loadFailed: 'Could not read on-device Embedding status',
    state: {
      remote: 'Using an external endpoint',
      notDownloaded: 'Model not downloaded',
      downloading: 'Downloading',
      downloadFailed: 'Download failed',
      failed: 'Unavailable',
      ready: 'Ready',
    },
    downloadDefault: (mb) => `Download the default model (~${mb} MB)`,
    downloadSelected: (mb) => `Download the selected model (~${mb} MB)`,
    retryDownload: 'Retry download',
    skipHint: 'Works without it: memory retrieval uses keyword full-text matching only.',
    remoteNote: 'The Embedding method is currently an external endpoint: memory text is sent there to be vectorized. To go back to on-device, pick "local" under "Embedding method" above; on-device models can still be downloaded in advance or deleted here.',
    downloadStarted: 'Download started; it takes effect automatically when done',
    removed: 'Model deleted',
    models: 'Models',
    inUse: 'In use',
    selected: 'Selected',
    installed: 'Downloaded',
    notInstalled: 'Not downloaded',
    size: (mb) => `${mb} MB`,
    dim: (n) => `${n}-dim`,
    resident: (mb) => `~${mb} MB in memory once loaded`,
    download: 'Download',
    redownload: 'Download again',
    remove: 'Delete',
    removeConfirm: (label) => `Delete "${label}"? You will need to download it again for semantic recall; until then memory retrieval falls back to keyword full-text matching.`,
    retry: 'Retry',
    progress: (receivedMb, totalMb, speedMb, source) => `${receivedMb}/${totalMb} MB${speedMb !== '' ? ` · ${speedMb} MB/s` : ''}${source !== '' ? ` · ${source}` : ''}`,
    verifying: 'Downloaded, verifying SHA256…',
    failed: (error) => `Download failed: ${error}`,
    engine: {
      title: 'Vector engine: ',
      idle: 'Not loaded (uses no memory; loads automatically on the first search once the model is in place)',
      loading: 'Loading…',
      ready: 'Loaded',
      failed: (detail) => `Unavailable: ${detail}`,
      loadMs: (ms) => `loaded in ${ms} ms`,
      lastEmbed: (ms) => `last embedding ${ms} ms`,
    },
    vector: {
      on: 'Semantic recall is active: memory retrieval = keyword full-text + vector similarity, fused.',
      off: 'Keyword full-text matching only right now (no vector recall).',
    },
    dir: 'Model folder: ',
    source: 'Models are downloaded directly from public sources (hf-mirror, a Hugging Face mirror, or huggingface.co) and verified by SHA256; they are not shipped with the installer.',
  },
  modelNames: {
    'multilingual-e5-small': 'multilingual-e5-small int8 (default)',
    'multilingual-e5-large': 'multilingual-e5-large q8',
  },
};
