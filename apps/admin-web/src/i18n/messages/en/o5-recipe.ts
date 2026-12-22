/** "Fetch native recipe" dialog strings (must mirror zh-CN/o5-recipe.ts). */
import type { o5Recipe as zh } from '../zh-CN/o5-recipe';
import type { Shape } from '../zh-CN';

const checkAddress = (kind: string): string =>
  'Make sure the address points at a recipe catalog JSON file (shaped like {"version":1,"recipes":[…]})';
/** Where to go when a source cannot be read: the catalogue shipped inside the app (core's builtin source) is always there, so it is the one pointer that always works. */
const BUILTIN_FALLBACK = 'switch to "Bundled example recipes" and start from the one shipped with the app';
const network = (kind: string): string =>
  kind === 'deployment'
      ? `First click "Test connection" to confirm the deployment is online and the address is right (internal deployments need the VPN); if it connects but still cannot be fetched, ${BUILTIN_FALLBACK}`
      : 'Check the address and your network (internal addresses need the company network or VPN), then try again';

export const o5Recipe: Shape<typeof zh> = {
  button: 'Fetch native recipe',
  modalTitle: 'Fetch native recipe',
  intro: 'Pick a source, then a recipe; review old and new values, tick the groups to write. You can roll back from "History" afterwards.',
  sourceLabel: 'Recipe source',
  recipeLabel: 'Recipe',
  sourceTypes: { url: 'URL', deployment: 'Deployment', builtin: 'Bundled' },
  builtinSources: { deployment: 'Voice model deployment self-report', 'custom-url': 'Custom URL (JSON)', builtin: 'Bundled example recipes' },
  noSources: 'No recipe source is enabled: turn on at least one under "Native recipe sources" in the voice model advanced settings.',
  loadingSources: 'Loading recipe sources…',
  urlLabel: 'Catalog address',
  urlPlaceholder: 'https://…/catalog.json',
  useSuggested: 'Use the homepage catalog',
  pull: 'Fetch',
  repull: 'Fetch again',
  pulling: 'Fetching…',
  defaultTag: 'Default',
  location: (where: string): string => `Read from: ${where}`,
  skippedEntries: (n: number): string => `${n} ${n === 1 ? 'entry was' : 'entries were'} skipped in the catalog`,
  notes: 'Notes',
  groups: { o5: 'MiniCPM-o 5.5 recipe', prompts: 'Prompts', router: 'Router', other: 'Outside the writable scope' },
  groupHints: {
    o5: 'Shell text, reference audio, checkpoint, unit policy and capability switches',
    prompts: 'Foreground task prompt, delegation rules, background system prompt',
    router: 'Delegation router (optional, unticked by default). The judge reuses the task model\'s key only when its endpoint has the same origin as the task model\'s; otherwise fill in the judge API key under "Delegation router", or routing falls back to rules',
    other: 'Recipes may not write these fields; listed for cross-checking only',
  },
  groupCounts: (write: number, total: number): string => (write > 0 ? `${write} to write / ${total} in total` : `Nothing to write / ${total} in total`),
  columns: { field: 'Field', current: 'Current value', next: 'Recipe value', status: 'Action' },
  status: { write: 'Will write', same: 'Unchanged', 'locked-file': 'Locked by config file', rejected: 'Rejected' },
  rejectReasons: {
    'bad-path': 'The key is not in "namespace.key" form',
    'out-of-scope': 'Recipes may only write the MiniCPM-o 5.5 recipe / prompts / router groups',
    'unknown-key': 'This version has no such setting (CPM-o Desktop may need an update)',
    'not-allowed': 'Endpoints, credentials and source settings may not be written by a recipe',
    secret: 'Recipes must not carry secrets',
    locked: 'Training-locked item, read-only',
    invalid: 'Invalid value',
  },
  lockedFile: (file: string): string => `Provided by the config file ${file} (the config file wins over this page); not overwritten`,
  emptyValue: '(empty)',
  expand: 'Expand',
  collapse: 'Collapse',
  previewOnly: 'Preview only: settings change only after you tick groups and click "Write"',
  preferIntro: (label: string, dialect: string): string => `Preselected the recommended recipe matching "${label}" (${dialect}); you can pick another in the list`,
  preferNoMatch: (dialect: string): string => `This source has no ${dialect} recipe; the list only has other protocols, check before writing`,
  rememberToEntry: (label: string): string => `Also record in "${label}": using it later restores the shell, reference audio, unit policy and the other recipe items`,
  confirm: (n: number): string => (n > 0 ? `Write (${n} ${n === 1 ? 'field' : 'fields'})` : 'Nothing to write'),
  applied: (summary: string): string => `Written: ${summary} (you can roll back from "History")`,
  appliedPart: (label: string, version: number): string => `${label} v${version}`,
  refreshedAfterChange: 'The recipe changed after the preview, so it was fetched again; review the new preview before writing',
  failureTitle: (source: string, step: string): string => `"${source}" failed at: ${step}`,
  nextStep: (text: string): string => `Next step: ${text}`,
  technicalDetail: (text: string): string => `Technical detail: ${text}`,
  steps: { prepare: 'pre-checks', connect: 'connecting to the source', read: 'reading the recipes', validate: 'validating the recipes', apply: 'writing settings' },
  failures: {
    'source-unknown': (): string => 'This recipe source is not available right now (it may have been turned off or removed, or this machine has no adapter for reading it)',
    'missing-url': (): string => 'No catalog address has been entered yet',
    'missing-endpoint': (): string => 'The "Model endpoint" is empty, so there is no deployment to fetch from',
    'invalid-config': (p): string =>
      p.kind === 'url' ? `The catalog address is invalid: ${p.url} (only http / https)` : p.kind === 'deployment' ? `The model endpoint is not a valid address: ${p.endpoint}` : 'The settings for this source are incomplete or invalid',
    unreachable: (p): string =>
      p.kind === 'deployment' ? `Cannot reach the deployment (${p.host})` : `Cannot reach ${p.host}`,
    timeout: (p): string =>
      `${p.host} did not answer within ${p.seconds} s`,
    tls: (p): string => `The certificate of ${p.host} failed verification`,
    auth: (): string => 'This address requires sign-in (HTTP 401)',
    forbidden: (): string => 'This address refused access (HTTP 403)',
    'not-open': (p): string => `This recipe catalog (${p.target}) is not open for reading without a key yet`,
    'not-found': (): string => 'There is no file at this address (HTTP 404)',
    'http-status': (p): string => `${p.host} returned HTTP ${p.status}`,
    'too-large': (p): string => `The response is too large (over ${p.megabytes} MB) to be a recipe catalog`,
    'not-json': (): string => 'The response is not JSON (maybe a sign-in or error page)',
    'bad-response': (): string => 'The catalog JSON has the wrong structure',
    empty: (): string => 'The catalog contains no recipes',
    'invalid-catalog': (): string => 'The recipe catalog has an invalid format',
    'no-native-recipe': (p): string =>
      `The deployment does not offer the native recipe interface (agent_tools_v2 ${p.status !== '' ? `returned HTTP ${p.status}` : 'is unavailable'})`,
    'recipe-not-found': (): string => 'This recipe is no longer in the source',
    changed: (): string => 'The recipe changed after the preview',
    'nothing-to-write': (): string => 'The ticked groups have nothing to write',
    'write-failed': (): string => 'Writing the settings failed',
  },
  nextSteps: {
    'source-unknown': (): string => 'Pick another source; if this machine cannot read that kind of source at all, turn the entry off in the list',
    // 推荐目录地址为空（本发行没有在线目录）时不拼那半句括号，改指随包内置目录
    'missing-url': (p): string =>
      p.suggestedUrl !== ''
        ? `Enter the address of a recipe catalog JSON and fetch again (on the company network you can use the homepage catalog ${p.suggestedUrl})`
        : `Enter the address of a recipe catalog JSON and fetch again; if you do not have one, ${BUILTIN_FALLBACK}`,
    'missing-endpoint': (): string => `Fill in the "Model endpoint" on this page first; or ${BUILTIN_FALLBACK}`,
    'invalid-config': (p): string =>
      p.kind === 'url' ? 'Check the spelling (it must start with https:// or http://)' : p.kind === 'deployment' ? 'Correct the "Model endpoint" on this page first' : 'Correct this entry under "Native recipe sources" in the voice model advanced settings',
    unreachable: (p): string => network(p.kind),
    timeout: (p): string => network(p.kind),
    tls: (p): string =>
      p.kind === 'deployment'
        ? `${p.selfSigned ? 'This is a self-signed certificate' : 'Self-signed or internal-CA certificate'}: under Settings › Models & endpoints › Voice model (foreground), edit this endpoint, check "Skip TLS certificate verification" and click "Save & use", or turn on the switch of the same name under the section's "Advanced"; to keep verification, start with NODE_EXTRA_CA_CERTS=<path to the CA certificate>; then pull again`
        : 'Check the computer clock and the company root certificate; for self-signed internal certificates start with NODE_EXTRA_CA_CERTS',
    auth: (): string => 'Use a catalog address that does not require sign-in',
    forbidden: (): string => 'Use a publicly readable catalog address',
    'not-open': (): string =>
      'Ask whoever maintains this catalog to open it for keyless reading; or switch to "Custom URL (JSON)"',
    'not-found': (): string => `Check the spelling; or ${BUILTIN_FALLBACK}`,
    'http-status': (): string => 'Check the address and try again later',
    'too-large': (p): string => checkAddress(p.kind),
    'not-json': (p): string => checkAddress(p.kind),
    'bad-response': (p): string => checkAddress(p.kind),
    empty: (): string => 'Ask the catalog maintainer to add recipes',
    'invalid-catalog': (): string => 'Ask the catalog maintainer to fix it to match the recipe catalog format',
    'no-native-recipe': (): string =>
      `Please ${BUILTIN_FALLBACK}; or ask the model team for this deployment's recipe (TTS prompt audio path, system reference audio path, system segments, checkpoint profile ID, FC unit policy)`,
    'recipe-not-found': (): string => 'Fetch again and review the new preview before writing',
    changed: (): string => 'Fetch again and review the new preview before writing',
    'nothing-to-write': (): string => 'Tick other groups; or this recipe is already in use',
    'write-failed': (): string => 'Send the error to the maintainer; anything already written can be rolled back from "History" on the settings page',
  },
  deployment: {
    title: 'Deployment self-report (for cross-checking only, not written)',
    taskPrompt: 'Deployment default task prompt',
    toolSurface: 'Tool surface: ',
    notReported: '(not reported)',
    delegation: 'Inferred delegation split (from the tool surface; suggestion only)',
    fcBoard: 'fc_board self-report (FC profile and unit budget)',
    v4Info: 'v4 deployment /v1/info self-report (raw)',
  },
};
