/** Textes de la fenêtre « Récupérer la recette native » (doit refléter zh-CN/o5-recipe.ts). */
import type { o5Recipe as zh } from '../zh-CN/o5-recipe';
import type { Shape } from '../zh-CN';

const checkAddress = (kind: string): string =>
  'Vérifiez que l’adresse pointe vers un fichier JSON de catalogue de recettes (de la forme {"version":1,"recipes":[…]})';
/** Où aller quand une source est illisible : le catalogue livré dans l’application (source builtin du cœur) est toujours là, c’est donc le seul renvoi qui marche à coup sûr. */
const BUILTIN_FALLBACK = 'choisissez « Recettes d’exemple incluses » et partez de celle livrée avec l’application';
const network = (kind: string): string =>
  kind === 'deployment'
      ? `Cliquez d’abord sur « Tester la connexion » pour vérifier que le déploiement est en ligne et l’adresse correcte (VPN requis pour les déploiements internes) ; si la connexion passe mais que la récupération échoue, ${BUILTIN_FALLBACK}`
      : 'Vérifiez l’adresse et le réseau (les adresses internes exigent le réseau de l’entreprise ou le VPN), puis réessayez';

export const o5Recipe: Shape<typeof zh> = {
  button: 'Récupérer la recette native',
  modalTitle: 'Récupérer la recette native',
  intro: 'Choisissez une source, puis une recette ; comparez anciennes et nouvelles valeurs, cochez les groupes à écrire. Retour arrière possible via « Historique ».',
  sourceLabel: 'Source de recettes',
  recipeLabel: 'Recette',
  sourceTypes: { url: 'URL', deployment: 'Déploiement', builtin: 'Incluses' },
  builtinSources: { deployment: 'Auto-déclaration du déploiement du modèle vocal', 'custom-url': 'URL personnalisée (JSON)', builtin: 'Recettes d’exemple incluses' },
  noSources: 'Aucune source de recettes activée : activez-en au moins une dans « Sources de recettes natives » des réglages avancés du modèle vocal.',
  loadingSources: 'Chargement des sources de recettes…',
  urlLabel: 'Adresse du catalogue',
  urlPlaceholder: 'https://…/catalog.json',
  useSuggested: 'Utiliser le catalogue de l’accueil',
  pull: 'Récupérer',
  repull: 'Récupérer à nouveau',
  pulling: 'Récupération…',
  defaultTag: 'Par défaut',
  location: (where: string): string => `Lu depuis : ${where}`,
  skippedEntries: (n: number): string => `${n} entrée${n > 1 ? 's' : ''} ignorée${n > 1 ? 's' : ''} dans le catalogue`,
  notes: 'Remarques',
  groups: { o5: 'Recette MiniCPM-o 5.5', prompts: 'Prompts', router: 'Routeur', other: 'Hors du périmètre modifiable' },
  groupHints: {
    o5: 'Texte d’enveloppe, audio de référence, checkpoint, politique d’unités et interrupteurs de capacités',
    prompts: 'Prompt de tâche du premier plan, règles de délégation, prompt système d’arrière-plan',
    router: 'Routeur de délégation (facultatif, décoché par défaut). Le juge ne réutilise la clé du modèle de tâche que si son point d’accès a la même origine ; sinon renseignez la clé API du juge dans « Routeur de délégation », faute de quoi le routage se fait par règles',
    other: 'Une recette ne peut pas écrire ces champs ; affichés pour vérification uniquement',
  },
  groupCounts: (write: number, total: number): string => (write > 0 ? `${write} à écrire / ${total} au total` : `Rien à écrire / ${total} au total`),
  columns: { field: 'Champ', current: 'Valeur actuelle', next: 'Valeur de la recette', status: 'Action' },
  status: { write: 'Sera écrit', same: 'Inchangé', 'locked-file': 'Verrouillé par le fichier de configuration', rejected: 'Refusé' },
  rejectReasons: {
    'bad-path': 'La clé n’est pas au format « espace.clé »',
    'out-of-scope': 'Une recette ne peut écrire que les groupes recette MiniCPM-o 5.5 / prompts / routeur',
    'unknown-key': 'Cette version n’a pas ce réglage (CPM-o Desktop doit peut-être être mis à jour)',
    'not-allowed': 'Les points d’accès, identifiants et réglages de source ne peuvent pas être écrits par une recette',
    secret: 'Une recette ne doit pas contenir de secret',
    locked: 'Élément verrouillé par l’entraînement, en lecture seule',
    invalid: 'Valeur invalide',
  },
  lockedFile: (file: string): string => `Fourni par le fichier de configuration ${file} (prioritaire sur cette page) ; non écrasé`,
  emptyValue: '(vide)',
  expand: 'Déplier',
  collapse: 'Replier',
  previewOnly: 'Aperçu seulement : les réglages ne changent qu’après avoir coché des groupes et cliqué sur « Écrire »',
  preferIntro: (label: string, dialect: string): string => `Recette recommandée présélectionnée pour « ${label} » (${dialect}) ; vous pouvez en changer dans la liste`,
  preferNoMatch: (dialect: string): string => `Cette source n’a aucune recette pour le protocole ${dialect} ; la liste ne contient que d’autres protocoles, vérifiez avant d’écrire`,
  rememberToEntry: (label: string): string => `Enregistrer aussi dans « ${label} » : l’utiliser restaurera automatiquement le shell, l’audio de référence, la unit policy et les autres éléments de recette`,
  confirm: (n: number): string => (n > 0 ? `Écrire (${n} champ${n > 1 ? 's' : ''})` : 'Rien à écrire'),
  applied: (summary: string): string => `Écrit : ${summary} (retour arrière possible via « Historique »)`,
  appliedPart: (label: string, version: number): string => `${label} v${version}`,
  refreshedAfterChange: 'La recette a changé après l’aperçu ; elle a été récupérée à nouveau, vérifiez le nouvel aperçu avant d’écrire',
  failureTitle: (source: string, step: string): string => `« ${source} » a échoué à l’étape : ${step}`,
  nextStep: (text: string): string => `Étape suivante : ${text}`,
  technicalDetail: (text: string): string => `Détail technique : ${text}`,
  steps: { prepare: 'vérifications préalables', connect: 'connexion à la source', read: 'lecture des recettes', validate: 'validation des recettes', apply: 'écriture des réglages' },
  failures: {
    'source-unknown': (): string => 'Cette source de recettes n’est pas disponible pour le moment (elle a peut-être été désactivée ou supprimée, ou cette machine n’a pas l’adaptateur permettant de la lire)',
    'missing-url': (): string => 'Aucune adresse de catalogue n’a été saisie',
    'missing-endpoint': (): string => 'Le « point d’accès du modèle » est vide : aucun déploiement à interroger',
    'invalid-config': (p): string =>
      p.kind === 'url' ? `Adresse de catalogue invalide : ${p.url} (http / https uniquement)` : p.kind === 'deployment' ? `Le point d’accès du modèle n’est pas une adresse valide : ${p.endpoint}` : 'Les réglages de cette source sont incomplets ou invalides',
    unreachable: (p): string =>
      p.kind === 'deployment' ? `Impossible de joindre le déploiement (${p.host})` : `Impossible de joindre ${p.host}`,
    timeout: (p): string =>
      `${p.host} n’a pas répondu en ${p.seconds} s`,
    tls: (p): string => `Le certificat de ${p.host} n’a pas passé la vérification`,
    auth: (): string => 'Cette adresse exige une connexion (HTTP 401)',
    forbidden: (): string => 'Cette adresse refuse l’accès (HTTP 403)',
    'not-open': (p): string => `Ce catalogue de recettes (${p.target}) n’est pas encore ouvert à la lecture sans clé`,
    'not-found': (): string => 'Aucun fichier à cette adresse (HTTP 404)',
    'http-status': (p): string => `${p.host} a renvoyé HTTP ${p.status}`,
    'too-large': (p): string => `La réponse est trop volumineuse (plus de ${p.megabytes} Mo) pour être un catalogue de recettes`,
    'not-json': (): string => 'La réponse n’est pas du JSON (peut-être une page de connexion ou d’erreur)',
    'bad-response': (): string => 'Le JSON du catalogue n’a pas la bonne structure',
    empty: (): string => 'Le catalogue ne contient aucune recette',
    'invalid-catalog': (): string => 'Le catalogue de recettes a un format invalide',
    'no-native-recipe': (p): string =>
      `Le déploiement ne fournit pas l’interface de recette native (agent_tools_v2 ${p.status !== '' ? `a renvoyé HTTP ${p.status}` : 'est indisponible'})`,
    'recipe-not-found': (): string => 'Cette recette n’est plus dans la source',
    changed: (): string => 'La recette a changé après l’aperçu',
    'nothing-to-write': (): string => 'Les groupes cochés n’ont rien à écrire',
    'write-failed': (): string => 'L’écriture des réglages a échoué',
  },
  nextSteps: {
    'source-unknown': (): string => 'Choisissez une autre source ; si cette machine ne sait pas lire ce type de source, désactivez l’entrée dans la liste',
    // 推荐目录地址为空（本发行没有在线目录）时不拼那半句括号，改指随包内置目录
    'missing-url': (p): string =>
      p.suggestedUrl !== ''
        ? `Saisissez l’adresse d’un catalogue JSON puis récupérez (sur le réseau de l’entreprise : catalogue de l’accueil ${p.suggestedUrl})`
        : `Saisissez l’adresse d’un catalogue JSON puis récupérez ; si vous n’en avez pas, ${BUILTIN_FALLBACK}`,
    'missing-endpoint': (): string => `Renseignez d’abord le « point d’accès du modèle » sur cette page ; ou ${BUILTIN_FALLBACK}`,
    'invalid-config': (p): string =>
      p.kind === 'url' ? 'Vérifiez l’orthographe (elle doit commencer par https:// ou http://)' : p.kind === 'deployment' ? 'Corrigez d’abord le « point d’accès du modèle » sur cette page' : 'Corrigez cette entrée dans « Sources de recettes natives » des réglages avancés du modèle vocal',
    unreachable: (p): string => network(p.kind),
    timeout: (p): string => network(p.kind),
    tls: (p): string =>
      p.kind === 'deployment'
        ? `${p.selfSigned ? 'Il s’agit d’un certificat auto-signé' : 'Certificat auto-signé ou d’AC interne'} : dans « Réglages › Modèles et points de terminaison › Modèle vocal (premier plan) », modifiez ce point de terminaison, cochez « Ignorer la vérification du certificat TLS » puis « Enregistrer et utiliser », ou activez l’interrupteur du même nom dans les « Réglages avancés » de la section ; pour garder la vérification, démarrez avec NODE_EXTRA_CA_CERTS=<chemin du certificat de l’AC> ; puis relancez la récupération`
        : 'Vérifiez l’horloge de l’ordinateur et le certificat racine de l’entreprise ; pour un certificat interne auto-signé, démarrez avec NODE_EXTRA_CA_CERTS',
    auth: (): string => 'Utilisez une adresse de catalogue sans connexion',
    forbidden: (): string => 'Utilisez une adresse de catalogue lisible publiquement',
    'not-open': (): string =>
      'Demandez au mainteneur de ce catalogue de l’ouvrir à la lecture sans clé ; ou choisissez « URL personnalisée (JSON) »',
    'not-found': (): string => `Vérifiez l’orthographe ; ou ${BUILTIN_FALLBACK}`,
    'http-status': (): string => 'Vérifiez l’adresse et réessayez plus tard',
    'too-large': (p): string => checkAddress(p.kind),
    'not-json': (p): string => checkAddress(p.kind),
    'bad-response': (p): string => checkAddress(p.kind),
    empty: (): string => 'Demandez au mainteneur du catalogue d’ajouter des recettes',
    'invalid-catalog': (): string => 'Demandez au mainteneur du catalogue de le corriger selon le format du catalogue de recettes',
    'no-native-recipe': (): string =>
      `Veuillez ${BUILTIN_FALLBACK} ; ou demandez à l’équipe modèle la recette de ce déploiement (chemin de l’audio de prompt TTS, chemin de l’audio de référence système, segments système, ID de profil du checkpoint, politique d’unités FC)`,
    'recipe-not-found': (): string => 'Récupérez à nouveau et vérifiez le nouvel aperçu avant d’écrire',
    changed: (): string => 'Récupérez à nouveau et vérifiez le nouvel aperçu avant d’écrire',
    'nothing-to-write': (): string => 'Cochez d’autres groupes ; ou cette recette est déjà en place',
    'write-failed': (): string => 'Envoyez l’erreur au mainteneur ; ce qui a déjà été écrit peut être annulé via « Historique » des réglages',
  },
  deployment: {
    title: 'Auto-déclaration du déploiement (vérification uniquement, non écrite)',
    taskPrompt: 'Prompt de tâche par défaut du déploiement',
    toolSurface: 'Surface d’outils : ',
    notReported: '(non déclaré)',
    delegation: 'Répartition de délégation déduite (d’après la surface d’outils ; suggestion seulement)',
    fcBoard: 'Auto-déclaration fc_board (profil FC et budget d’unités)',
    v4Info: 'Auto-déclaration /v1/info du déploiement v4 (brute)',
  },
};
