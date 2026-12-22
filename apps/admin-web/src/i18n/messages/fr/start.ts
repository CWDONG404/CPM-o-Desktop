/** Chaînes de la surface « start » (doivent refléter zh-CN/start.ts). */
import type { start as zh } from '../zh-CN/start';
import type { Shape } from '../zh-CN';

export const start: Shape<typeof zh> = {
  greeting: {
    night: 'Il est tard.',
    morning: 'Bonjour.',
    afternoon: 'Bon après-midi.',
    evening: 'Bonsoir.',
  },
  brief: {
    lastTime: (brief: string): string => `La dernière fois : ${brief}`,
    firstMeeting: 'C’est votre première rencontre. Dites quelque chose, il apprendra peu à peu à vous connaître.',
    seeMemory: 'Voir ce dont il se souvient',
  },
  backgroundRecap: {
    lead: (done: number, failed: number, afterSession = true): string => {
      const since = afterSession ? 'Depuis votre dernière session, ' : '';
      return done > 0 && failed > 0
        ? `${since}${done} tâche${done > 1 ? 's' : ''} en arrière-plan ${done > 1 ? 'sont terminées' : 'est terminée'} et ${failed} ${failed > 1 ? 'n’ont' : 'n’a'} pas abouti`
        : done > 0
          ? `${since}${done} tâche${done > 1 ? 's' : ''} en arrière-plan ${done > 1 ? 'sont terminées' : 'est terminée'}`
          : `${since}${failed} tâche${failed > 1 ? 's' : ''} en arrière-plan ${failed > 1 ? 'n’ont' : 'n’a'} pas abouti`;
    },
    list: (items: string[], more: number): string =>
      ` : ${items.join(' ; ')}${more > 0 ? ` et ${more} autre${more > 1 ? 's' : ''}` : ''}.`,
    view: 'Voir',
    dismiss: 'Ne plus me le rappeler',
  },
  mic: {
    startTalking: 'Commencer à parler',
    connecting: 'Connexion…',
    sharedMemory: 'Mémoire partagée',
  },
  pet: {
    label: 'Mascotte de bureau',
    tooltip: {
      on: 'Mascotte : activée. Cliquer pour la désactiver',
      off: 'Mascotte : désactivée. Cliquer pour l’activer',
      hidden: 'Mascotte : masquée pour le moment. Cliquer pour l’afficher',
    },
    state: {
      on: 'Mascotte : activée',
      off: 'Mascotte : désactivée',
      hidden: 'Mascotte : masquée pour le moment',
    },
    toggleFailed: (reason: string): string => `Impossible de basculer la mascotte : ${reason}`,
  },
  summary: {
    thisSession: (parts: string): string => `Cette session : ${parts}`,
    showOptions: 'Options de session',
    hideOptions: 'Masquer les options',
  },
  group: {
    label: 'Groupe de la nouvelle session',
    defaultGroup: 'Groupe par défaut',
  },
  channels: {
    text: 'Texte',
    voice: 'Voix',
    video: 'Vidéo',
    toolCalls: 'Appels d’outils',
    tripleComingSoon: 'Texte + voix + vidéo bientôt disponible',
    voiceWith: (model: string): string => `Voix (${model})`,
    videoUnsupported: 'GPT-Live ne prend pas en charge la vidéo',
    toolCallsGptLive: 'GPT-Live n’appelle aucun outil au premier plan : recherches et actions passent toujours par l’arrière-plan',
  },
  request: {
    label: 'Cette session demande',
    hint: '· Avec la vidéo, mode=video ; sans appels d’outils, la session passe en duplex simple et « Confier à l’arrière-plan » est indisponible',
    tooltip: 'mode : modalité d’entrée de la session — audio = voix seule, video = voix + image. fc : function calling — le modèle vocal de premier plan peut-il appeler des outils (y compris « Confier à l’arrière-plan »).',
  },
  options: {
    videoSource: 'Source vidéo',
    camera: 'Caméra',
    screenShare: 'Partage d’écran',
    screenWithCamera: 'Écran + caméra',
    memorySpace: 'Espace mémoire',
    sharedMemory: 'Mémoire partagée',
    sharedMemoryEmpty: 'Mémoire partagée · vide',
    sharedMemoryWithCount: (n: number): string => `Mémoire partagée · ${n} ${n <= 1 ? 'entrée' : 'entrées'}`,
    sharedMemoryAtLeast: (n: number): string => `Mémoire partagée · ${n}+ entrées`,
    separateSpace: (name: string): string => `Espace séparé · ${name}`,
    newSpacePlaceholder: 'Nom du nouvel espace séparé (ex. test)',
    useIt: 'Utiliser',
    permission: 'Autorisations',
    permissionGlobal: 'Global',
    permissionGlobalHint: 'Modifier ceci revient à modifier Réglages › Autorisations et sécurité : cela s’applique à toutes les sessions et à toutes les tâches en arrière-plan',
    promptLanguage: 'Langue',
    promptLanguageAuto: (label: string): string => `Langue de l’interface (${label})`,
    promptLanguageCustom: (label: string, tag: string): string => `${label} · ${tag}`,
    promptLanguageHint: 'Langue des prompts système de cette session (les prompts de chaque langue se modifient dans Réglages › Prompts système)',
    muteOnConnect: 'Démarrer en sourdine',
    shareFullText: 'Partager le texte complet avec les tâches en arrière-plan',
  },
  running: {
    title: 'Encore en cours en arrière-plan',
    count: (n: number): string => `${n}`,
    startedAtStep: (clock: string, step: number): string => `Lancée à ${clock} · étape ${step}`,
  },
};
