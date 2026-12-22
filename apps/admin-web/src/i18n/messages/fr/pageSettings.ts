/** "pageSettings" surface (must mirror zh-CN/pageSettings.ts). */
import type { pageSettings as zh } from '../zh-CN/pageSettings';
import type { Shape } from '../zh-CN';

export const pageSettings: Shape<typeof zh> = {
  button: 'Paramètres',
  buttonHint: (title: string) => `Ouvrir « ${title} »`,
  close: 'Fermer les paramètres',
  empty: 'Rien à régler sur cette page pour l’instant : ses panneaux de configuration ne figurent pas dans le registre (plugin désactivé ou serveur plus ancien).',
  registry: 'Registre de configuration',
  where: {
    memoryNamespace: 'Paramètres de cette page › Centre de mémoire › Espace de noms de la mémoire',
    memoryCenter: 'Paramètres de cette page › Centre de mémoire',
    perception: 'Paramètres de cette page › Réveil et détection de visage',
  },
  pages: {
    memory: {
      title: 'Paramètres de la mémoire',
      description: 'Le centre de mémoire (espace de noms, nombre d’entrées de mémoire à long terme injectées et budget de tokens, distillation L2) et la compression de la mémoire des sessions de premier plan. Enregistré aussitôt, appliqué à chaud.',
    },
    automation: {
      title: 'Paramètres de l’automatisation',
      description: 'Activation, seuils et hystérésis du mot d’éveil et de la détection de visages, ainsi que les seuils du filtre d’entrée et les paramètres des actions déclenchées par la barrière de règles. Enregistré aussitôt, appliqué à chaud.',
    },
    capabilities: {
      title: 'Paramètres des capacités',
      description: 'Paramètres de service des outils intégrés (fournisseurs de recherche et clés, délai de read_web…), profil par défaut, surcharges de profils et limite de concurrence des sous-agents, et mode de revue des outils enregistrés à chaud. Les interrupteurs par outil restent dans les onglets ; le compagnon de lecture du navigateur est dans Réglages › Compagnon de lecture du navigateur.',
    },
    canvas: {
      title: 'Paramètres des canevas',
      description: 'Règles des canevas créés par le modèle d’arrière-plan : code personnalisé autorisé ou non, taille du code et nombre de canevas par session, retour des événements du canevas vers l’arrière-plan. Les modèles se gèrent sur cette page.',
    },
  },
  notes: {
    brainTools: 'Les interrupteurs par outil sont dans l’onglet « Outils d’arrière-plan » de cette page ; ici, seulement les paramètres de service.',
    agentRunner: 'Détection locale, mode d’exécution et activation de chaque profil se règlent dans l’onglet « Sous-agents » de cette page ; ici : profil par défaut, JSON brut des surcharges de profils et limite de concurrence.',
    toolRegistry: 'Les outils enregistrés à chaud en attente de revue s’approuvent ou se refusent dans l’onglet « Enregistrés à chaud » de cette page.',
  },
};
