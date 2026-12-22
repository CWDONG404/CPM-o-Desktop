/** Textes de la surface « artifacts » (structure identique à zh-CN/artifacts.ts) : page Résultats. */
import type { artifacts as zh } from '../zh-CN/artifacts';
import type { Shape } from '../zh-CN';

export const artifacts: Shape<typeof zh> = {
  description: 'Ce que l’arrière-plan a produit et photographié : artefacts, notes, sorties de commande et photos, classés par jour',
  searchPlaceholder: 'Recherche plein texte + sémantique',
  all: (n: number): string => `Tout ${n}`,
  empty: 'Rien pour l’instant — confiez quelque chose à l’assistant dans une conversation.',
  emptyFiltered: 'Aucun résultat ne correspond.',
  taskRef: (id: string): string => `Tâche ${id}`,
  runNotExited: '[sortie anormale]',
  resizeHandle: 'Glisser pour redimensionner le panneau de détail',
  closeDetail: 'Fermer le détail',
  loadingBody: 'Récupération du texte complet…',
  bodyUnavailable: '(Texte complet indisponible : il a pu être nettoyé, ou il n’est pas dans l’espace de mémoire courant — voici l’aperçu)',
};
