/** Chaînes de la surface « onboarding » (doivent refléter zh-CN/onboarding.ts) : l’assistant de configuration après installation. */
import type { onboarding as zh } from '../zh-CN/onboarding';
import type { Shape } from '../zh-CN';

export const onboarding: Shape<typeof zh> = {
  shell: {
    title: 'Assistant de configuration',
    progress: (index: number, total: number): string => `Étape ${index} sur ${total}`,
  },
  steps: {
    welcome: { title: 'Bienvenue', brief: 'Environ 3 minutes' },
    models: {
      title: 'Modèles',
      brief: 'Requis · connexion ou configuration manuelle',
      intro: 'Les sessions vocales ont besoin d’un modèle vocal (avant-plan), et les tâches confiées à l’arrière-plan d’un modèle de tâches. Choisissez comment les connecter :',
    },
    voice: {
      title: 'Modèle vocal (MiniCPM-o 5.5)',
      brief: 'Requis · modèle de conversation des sessions vocales',
      intro:
        'C’est lui qui vous écoute et vous répond à voix haute dans les sessions vocales ; sans lui, impossible de commencer à parler. Saisissez l’adresse du service de modèle vocal, et un Token s’il exige une authentification. ' +
        'Les réponses parlées sont activées par défaut : il faut donc aussi un audio de référence (audio TTS Prompt). Si vous hésitez sur le protocole ou l’audio, utilisez « Récupérer la recette native » ci-dessous pour les remplir automatiquement.',
    },
    brain: {
      title: 'Modèle de tâches',
      brief: 'Requis · raisonnement en arrière-plan et appels d’outils',
      intro: 'Les tâches confiées à l’arrière-plan sont raisonnées, exécutées avec des outils et conclues par ce modèle : saisissez un point de terminaison OpenAI-compatible, un nom de modèle et une clé API.',
    },
    asr: {
      title: 'Transcription vocale (ASR)',
      brief: 'Recommandé · activé par défaut, journaux de session recherchables',
      intro: 'La transcription locale est activée par défaut : elle transforme vos paroles en texte pour rendre les journaux de session recherchables et relisibles. La première fois, un modèle d’environ 228 Mo (environ 78 Mo sur les machines de 8 Go de mémoire ou moins) se télécharge automatiquement en arrière-plan ; l’audio ne quitte pas cet ordinateur. Désactivez-la ici si vous n’en voulez pas.',
    },
    embedding: {
      title: 'Recherche en mémoire par Embedding',
      brief: 'Facultatif · rappel de la mémoire à long terme par le sens',
      intro: 'Le rappel de la mémoire à long terme par le sens repose sur lui. Par défaut, il s\'exécute sur cet ordinateur et le texte ne quitte pas la machine ; le modèle (environ 129 Mo) n\'est jamais téléchargé automatiquement : cliquez sur « Télécharger » dans la carte du modèle ci-dessous. Vous pouvez passer cette étape : la recherche en mémoire revient alors à la correspondance plein texte par mots-clés.',
    },
    preferences: {
      title: 'Préférences',
      brief: 'Facultatif · mot de réveil et niveau d’autorisation',
      intro: 'Le mot de réveil sert à « Appeler son nom pour parler » de la mascotte (à activer dans Réglages › Mascotte de bureau, désactivé par défaut) ; le niveau d’autorisation décide si l’arrière-plan vous demande avant d’agir. Les deux restent modifiables plus tard dans les Réglages.',
    },
    appearance: {
      title: 'Apparence',
      brief: 'Facultatif · verre liquide et palette',
      intro: 'Choisissez un style d’interface et une palette de couleurs. Chaque choix s’applique aussitôt : la fenêtre se recharge une fois et vous restez à cette étape. Vous pourrez tout modifier à tout moment dans « Réglages › Apparence » ; désactiver le verre liquide (choisir « Standard ») réduit la charge GPU et la consommation.',
    },
    finish: { title: 'Terminé', brief: 'Voir où en sont les choses' },
  },
  welcome: {
    title: 'Bienvenue dans CPM-o Desktop',
    titleRestart: 'Refaire la configuration',
    lead: 'Avant de commencer, configurez quatre éléments : ',
    leadRestart: 'Vérifiez maintenant quatre éléments dans l’ordre : ',
    body: 'le modèle vocal, le modèle de tâches, la transcription vocale et la recherche en mémoire. Cela prend environ 3 minutes et seuls les deux premiers sont requis ; chaque étape peut être passée, et vous pourrez refaire ce parcours à tout moment depuis « Réglages › À propos et mises à jour › Relancer l’assistant d’installation ».',
    essentials: {
      voice: { title: 'Modèle vocal', note: 'Modèle de conversation des sessions vocales (requis)' },
      brain: { title: 'Modèle de tâches', note: 'Raisonnement en arrière-plan et appels d’outils (requis)' },
      asr: { title: 'Transcription vocale', note: 'Journaux de session recherchables (activé par défaut, l’audio reste sur cet ordinateur)' },
      embedding: { title: 'Recherche en mémoire', note: 'Rappel sémantique par Embedding (facultatif)' },
    },
    start: 'Commencer la configuration',
  },
  config: {
    loadFailed: (namespace: string): string => `Échec du chargement de la configuration : ${namespace}`,
    fileFallbackName: 'fichier de configuration',
    fileProvided: (count: number): string =>
      count > 1
        ? `Les ${count} éléments ci-dessous proviennent du fichier de configuration et sont en lecture seule ici`
        : 'L’élément ci-dessous provient du fichier de configuration et est en lecture seule ici',
    fileProvidedEdit: (labels: string[]): string => `${labels.join(', ')} : pour ${labels.length > 1 ? 'les' : 'le'} modifier, éditez`,
    fileProvidedRestart: 'puis redémarrez l’application.',
    reachable: (latencyMs: number): string => `Joignable (${latencyMs} ms)`,
    unreachable: 'Injoignable',
    checkFailed: 'La requête de test a échoué',
  },
  permission: {
    title: 'Niveau d’autorisation',
    hint: 'Si l’arrière-plan vous demande avant d’agir ; enregistré dès la sélection, le prochain tour d’outils suit le nouveau niveau',
  },
  preferences: {
    kwsTitle: 'Mot de réveil',
    kwsHint: 'Une fois « Appeler son nom pour parler » activé dans Réglages › Mascotte de bureau (désactivé par défaut), dire un mot de réveil d’ici lance la conversation ; désactivé, le worker de mot de réveil ne tourne pas',
  },
  voice: {
    recipeTitle: 'Remplir automatiquement (facultatif)',
    recipeHint: 'Si le service de modèle vocal fournit ses propres réglages recommandés (audio de référence, segments de prompt, etc.), récupérez-les en un clic : ils sont d’abord prévisualisés et rien n’est écrit avant votre confirmation. Enregistrez d’abord le point de terminaison du modèle ci-dessus.',
  },
  appearance: {
    continueHint: 'Rien ne vous empêche de continuer : passez à l’étape suivante et ajustez cela plus tard dans « Réglages › Apparence ».',
  },
  finish: {
    titleReady: 'Configuration terminée',
    titlePending: 'Voyons ce qui manque encore',
    checklistTitle: 'État de préparation actuel',
    note: 'Chaque ligne ouvre le réglage correspondant. Vous retrouverez cette liste en haut de « Réglages › Modèles et points de terminaison » ; pour refaire le parcours, utilisez « Réglages › Modèles et points de terminaison › Lancer l’assistant ».',
    start: 'Commencer',
    settings: 'Ouvrir les réglages',
  },
};
