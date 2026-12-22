/** Textes de la surface « tasks » (structure identique à zh-CN/tasks.ts) : page Tâches et regroupement des tâches. */
import type { tasks as zh } from '../zh-CN/tasks';
import type { Shape } from '../zh-CN';

export const tasks: Shape<typeof zh> = {
  description: 'Ce que l’arrière-plan a fait pour vous, regroupé par séance',
  listTitle: 'la liste des tâches',
  tabs: {
    background: 'Tâches en arrière-plan',
    todo: 'À faire',
    cron: 'Planifiées',
  },
  filters: {
    bySession: 'Par séance',
    active: (n: number): string => (n > 0 ? `En cours ${n}` : 'En cours'),
    failed: (n: number): string => (n > 0 ? `Échecs ${n}` : 'Échecs'),
    activeHint: 'Les tâches en cours restent toujours dans la liste (jamais retirées de la mémoire) : ce total est complet',
    failedHintAll: 'Vous êtes remonté jusqu’à la tâche la plus ancienne : ce total est complet',
    failedHintPartial: 'Ne compte que les tâches chargées ; pour les échecs plus anciens, utilisez « Charger les tâches plus anciennes » en bas de la liste',
  },
  row: {
    pendingSends: (n: number): string => `Relances ${n}`,
    openPipes: (n: number): string => `Canaux ${n}`,
    ago: (seconds: number): string => ` (il y a ${seconds} s)`,
  },
  group: {
    currentTag: 'Séance en cours',
    continuingTag: 'Séance terminée · suite en arrière-plan',
    backToSession: 'Revenir à la séance',
    replay: 'Revoir',
    sessionFallback: (id: string): string => `Séance ${id}`,
    continued: 'vous avez choisi « laisser l’arrière-plan finir »',
    doneAfterEnd: (n: number): string => `${n} de plus ${n === 1 ? 'terminée' : 'terminées'} après la fin de la séance`,
    cron: {
      title: 'Tâches planifiées',
      meta: 'Lancées automatiquement à l’heure dite · hors de toute séance vocale',
    },
    orphan: {
      title: 'Automatisation / API externe',
      meta: 'Hors de toute séance vocale',
    },
  },
  empty: {
    active: 'Rien ne tourne en ce moment.',
    failedAll: 'Aucune tâche en échec.',
    failedLoaded: 'Aucune des tâches chargées n’a échoué.',
    none: 'Pas encore de tâche en arrière-plan — confiez quelque chose de costaud à l’assistant dans une conversation et elles apparaîtront ici.',
  },
  attention: {
    title: 'À regarder',
    failed: (reason: string): string => `n’a pas abouti : ${reason}`,
    unknownReason: 'raison inconnue',
  },
  ledger: {
    loaded: (n: number): string => `${n} ${n === 1 ? 'tâche chargée' : 'tâches chargées'}`,
    total: (n: number): string => `${n} ${n === 1 ? 'tâche' : 'tâches'} au total`,
    hint: 'La liste commence par les tâches gardées en mémoire : celles en cours, celles des séances ouvertes, plus les 200 tâches de conversation les plus récentes et les 200 tâches les plus récentes lancées par une planification, une règle ou l’API externe (les sous-tâches suivent leur parent, classées par dernière activité ; juste après un redémarrage, ce sont les 200 dernières lignes). Les plus anciennes restent dans la base locale (brain_tasks) : utilisez « Charger les tâches plus anciennes » en bas de la liste. Le total ne compte que les tâches de premier niveau chargées ; les sous-tâches sont repliées sous leur parent',
  },
  earlier: {
    button: 'Charger les tâches plus anciennes',
    loading: 'Recherche plus loin…',
    noneNew: 'Rien de nouveau cette fois — cliquez encore pour continuer à remonter',
    added: (n: number): string => `${n} ${n === 1 ? 'tâche plus ancienne trouvée et intégrée' : 'tâches plus anciennes trouvées et intégrées'} aux groupes ci-dessus`,
    addedWithFailed: (n: number, failed: number): string =>
      `${n} ${n === 1 ? 'tâche plus ancienne trouvée et intégrée' : 'tâches plus anciennes trouvées et intégrées'} aux groupes ci-dessus (dont ${failed} en échec)`,
    pending: 'Les tâches plus anciennes sont encore dans la base locale',
    exhausted: 'Vous êtes remonté jusqu’à la tâche la plus ancienne — cette liste est complète',
    scopeNote: 'Le regroupement, les filtres et les totaux ne portent que sur ce qui est chargé',
    note: (lead: string, tail: string): string => `${lead}. ${tail}`,
    loadFailed: (reason: string): string => `Échec du chargement des tâches plus anciennes : ${reason}`,
  },
};
