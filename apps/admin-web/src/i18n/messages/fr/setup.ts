/** Chaînes de la surface « setup » (doivent refléter zh-CN/setup.ts) : la liste de préparation partagée par la page d’accueil, Réglages › Démarrage rapide et l’étape finale de l’assistant. */
import type { setup as zh } from '../zh-CN/setup';
import type { Shape } from '../zh-CN';

export const setup: Shape<typeof zh> = {
  essentials: {
    o5Adapter: { title: 'Modèle vocal (MiniCPM-o 5.5)', why: 'Le modèle de conversation des sessions vocales ; sans lui, impossible de commencer à parler' },
    brain: { title: 'Modèle de tâches', why: 'Raisonne sur les tâches confiées à l’arrière-plan, appelle les outils et rend ses conclusions' },
    asr: { title: 'Transcription vocale (ASR)', why: 'Transforme vos paroles en texte pour que les journaux de session puissent être recherchés et relus' },
    embedding: { title: 'Embedding (recherche en mémoire)', why: 'Rappelle la mémoire à long terme par le sens ; le modèle local se télécharge d\'un clic, sans lui seule la recherche plein texte par mots-clés subsiste' },
    perceptionKws: { title: 'Mot de réveil', why: 'Sert à « Appeler son nom pour parler » de la mascotte : une fois activé dans Réglages › Mascotte de bureau (désactivé par défaut), dites son nom pour commencer à parler, sans appuyer sur un bouton' },
    executor: { title: 'Sous-agents (agents CLI)', why: 'Permet à l’arrière-plan de confier les gros travaux à des agents en ligne de commande comme Claude Code ou Codex ; leurs questions et demandes d’autorisation vous parviennent' },
    promptFreshness: { title: 'Prompts peut-être obsolètes', why: 'Un prompt enregistré contient les détails d’une ancienne session, cite des outils retirés ou garde d’anciennes règles ; mieux vaut revenir à la valeur par défaut' },
  },
  o5AdapterGptLive: { title: 'Modèle vocal (GPT-Live)', why: 'Le modèle de conversation des sessions vocales (OpenAI GPT-Live) ; sans lui, impossible de commencer à parler' },
  state: {
    ready: 'Prêt',
    unknown: 'Inconnu',
  },
  action: {
    ok: 'Voir la configuration',
    off: 'Activer',
    warn: 'Ouvrir les réglages',
    fail: 'Ouvrir les réglages',
    unknown: 'Ouvrir les réglages',
  },
  detail: {
    missing: 'Non renvoyé par la vérification de préparation (le plugin correspondant n’est pas chargé)',
    loading: 'Lecture des résultats de la vérification de préparation…',
  },
  summary: {
    checking: 'Vérification de la préparation…',
    blocked: (missing: string[]): string => `Impossible de commencer pour l’instant, il manque : ${missing.join(', ')}`,
    ready: (ok: number, total: number): string => `Éléments requis prêts, ${ok}/${total} disponibles`,
    attention: (names: string[]): string => `Prêt à commencer ; à traiter : ${names.join(', ')}`,
  },
  checklist: {
    title: 'Liste de préparation',
    readyCount: (ok: number, total: number): string => `${ok}/${total} prêts`,
    runGuide: 'Lancer l’assistant',
    expand: 'Déplier',
    collapse: 'Replier',
  },
  /** Stale-prompt reminder: shared by the checklist row and the settings field notice (reasons come from the structured precheck details). */
  promptFreshness: {
    action: 'Restaurer les valeurs par défaut',
    fields: {
      brain: { systemPrompt: 'Prompt système du modèle de tâches' },
      interaction: { taskPrompt: 'Prompt de tâche du modèle vocal', delegationContract: 'Règles de délégation', taskPromptEn: 'Prompt de tâche du modèle vocal (English)', delegationContractEn: 'Règles de délégation (English)' },
    },
    runtimeContext: 'contient le contexte d’exécution d’une ancienne session (session_id / current_time_iso …)',
    retiredTools: (tools: string): string => `cite des outils retirés : ${tools}`,
    legacyRules: {
      'delegate-all-facts': 'garde l’ancienne règle « déléguer tout fait objectif » (recherche simple, calcul et cartes légères passent désormais d’abord par les outils de premier plan)',
      'cron-for-time': 'garde l’ancien conseil « obtenir l’heure avec cron_schedule » (l’heure est désormais fournie par le contexte d’exécution de la session)',
      'legacy-default': 'reprend mot pour mot un ancien texte par défaut (la valeur par défaut a changé depuis)',
    },
    fromFile: (line: string): string => `${line} (fourni par le fichier de configuration ; modifiez-le là-bas)`,
    line: (field: string, reasons: string): string => `${field} : ${reasons}`,
    listSep: ' ; ',
    reasonSep: ', ',
    toolSep: ', ',
    notice: (reasons: string): string => `Ce prompt est peut-être obsolète : ${reasons}. Mieux vaut restaurer la valeur par défaut (rien n’est modifié automatiquement).`,
    fileHint: 'Cette valeur vient du fichier de configuration : modifiez-la là-bas (ou supprimez-la pour revenir à la valeur par défaut).',
    restore: 'Restaurer la valeur par défaut',
    restoreConfirm: 'Remplacer ce prompt par la valeur par défaut ? Le texte actuel reste dans l’historique et peut être récupéré.',
    restoreConfirmOk: 'Restaurer',
    restored: 'Valeur par défaut restaurée',
  },
};
