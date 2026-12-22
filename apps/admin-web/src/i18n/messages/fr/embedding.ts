/** Textes de la surface « embedding » (même structure que zh-CN/embedding.ts) : la carte du modèle Embedding local sous Réglages › Recherche et l'étape Embedding de l'assistant. */
import type { embedding as zh } from '../zh-CN/embedding';
import type { Shape } from '../zh-CN';

export const embedding: Shape<typeof zh> = {
  card: {
    title: 'Modèle Embedding sur l\'appareil',
    intro:
      'Par défaut, la recherche en mémoire calcule les embeddings sur cet ordinateur : le texte ne quitte pas la machine et aucune clé API n\'est nécessaire. Le modèle n\'est jamais téléchargé automatiquement : cliquez sur « Télécharger » ici (modèle par défaut d\'environ 129 Mo ; il prend effet dès la fin du téléchargement). Sans lui, tout fonctionne quand même : la recherche en mémoire se limite simplement à la correspondance plein texte par mots-clés, sans rappel sémantique.',
    loadFailed: 'Impossible de lire l\'état de l\'Embedding sur l\'appareil',
    state: {
      remote: 'Point de terminaison externe en cours d\'utilisation',
      notDownloaded: 'Modèle non téléchargé',
      downloading: 'Téléchargement',
      downloadFailed: 'Échec du téléchargement',
      failed: 'Indisponible',
      ready: 'Prêt',
    },
    downloadDefault: (mb) => `Télécharger le modèle par défaut (~${mb} Mo)`,
    downloadSelected: (mb) => `Télécharger le modèle sélectionné (~${mb} Mo)`,
    retryDownload: 'Réessayer le téléchargement',
    skipHint: 'Fonctionne sans lui : la recherche en mémoire n\'utilise alors que la correspondance plein texte par mots-clés.',
    remoteNote: 'La méthode d\'embedding actuelle est un point de terminaison externe : le texte de la mémoire y est envoyé pour être vectorisé. Pour revenir à l\'appareil, choisissez « local » dans « Méthode d\'embedding » ci-dessus ; les modèles locaux peuvent toujours être téléchargés à l\'avance ou supprimés ici.',
    downloadStarted: 'Téléchargement lancé ; il prend effet automatiquement à la fin',
    removed: 'Modèle supprimé',
    models: 'Modèles',
    inUse: 'Utilisé',
    selected: 'Sélectionné',
    installed: 'Téléchargé',
    notInstalled: 'Non téléchargé',
    size: (mb) => `${mb} Mo`,
    dim: (n) => `${n} dimensions`,
    resident: (mb) => `~${mb} Mo en mémoire une fois chargé`,
    download: 'Télécharger',
    redownload: 'Retélécharger',
    remove: 'Supprimer',
    removeConfirm: (label) => `Supprimer « ${label} » ? Il faudra le retélécharger pour le rappel sémantique ; d'ici là, la recherche en mémoire revient à la correspondance plein texte par mots-clés.`,
    retry: 'Réessayer',
    progress: (receivedMb, totalMb, speedMb, source) => `${receivedMb}/${totalMb} Mo${speedMb !== '' ? ` · ${speedMb} Mo/s` : ''}${source !== '' ? ` · ${source}` : ''}`,
    verifying: 'Téléchargé, vérification SHA256…',
    failed: (error) => `Échec du téléchargement : ${error}`,
    engine: {
      title: 'Moteur vectoriel : ',
      idle: 'Non chargé (aucune mémoire ; se charge automatiquement à la première recherche une fois le modèle en place)',
      loading: 'Chargement…',
      ready: 'Chargé',
      failed: (detail) => `Indisponible : ${detail}`,
      loadMs: (ms) => `chargé en ${ms} ms`,
      lastEmbed: (ms) => `dernière vectorisation ${ms} ms`,
    },
    vector: {
      on: 'Rappel sémantique actif : recherche en mémoire = plein texte par mots-clés + similarité vectorielle, fusionnés.',
      off: 'Correspondance plein texte par mots-clés uniquement pour l\'instant (pas de rappel vectoriel).',
    },
    dir: 'Dossier des modèles : ',
    source: 'Les modèles sont téléchargés directement depuis des sources publiques (hf-mirror, un miroir Hugging Face, ou huggingface.co) et vérifiés par SHA256 ; ils ne sont pas livrés avec l\'installateur.',
  },
  modelNames: {
    'multilingual-e5-small': 'multilingual-e5-small int8 (par défaut)',
    'multilingual-e5-large': 'multilingual-e5-large q8',
  },
};
