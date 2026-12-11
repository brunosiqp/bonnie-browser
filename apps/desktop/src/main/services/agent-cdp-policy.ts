import { agentUrlAllowed, webUrlOrNull } from '../../shared/urls';
import { posix, win32 } from 'node:path';
import { hostPlatform } from '../os';
import { canonicalPath, isPathBelow, isPathInside } from './paths';

/**
 * Which protocol commands a client may send to a page of an agent session.
 *
 * The page protocol of the browser engine reaches far beyond one page: files of the machine,
 * other pages of this process, the browser as a whole. A client therefore gets a fixed list of
 * domains that page automation needs, and inside those domains the commands that leave the
 * page are refused or narrowed. Anything not listed here is refused, so a command added to
 * the protocol by a later engine version stays closed until it is reviewed.
 */

export interface TabCommandContext {
  /**
   * Directories of the session whose files may be attached to file inputs (its uploads).
   * Empty when the session has none: attaching files is then refused altogether.
   */
  uploadDirs: readonly string[];
  /** Stream handles this client received from its own commands. */
  streams?: ReadonlySet<string>;
  platform?: NodeJS.Platform;
  /** Resolves links in a path. Injected by tests. */
  canonical?: (path: string) => string;
}

/** Domains whose commands only ever act on the page they are sent to. */
const PAGE_DOMAINS = new Set([
  'Accessibility',
  'Animation',
  'Audits',
  'CSS',
  'Console',
  'DOM',
  'DOMDebugger',
  'DOMSnapshot',
  'DOMStorage',
  'Debugger',
  'DeviceOrientation',
  'Emulation',
  'EventBreakpoints',
  'Fetch',
  'HeapProfiler',
  'IndexedDB',
  'Input',
  'Inspector',
  'LayerTree',
  'Log',
  'Media',
  'Network',
  'Overlay',
  'Page',
  'Performance',
  'PerformanceTimeline',
  'Profiler',
  'Runtime',
  'Schema',
  'Security',
  'ServiceWorker',
  'WebAudio',
  'WebAuthn',
]);

/** Domains of which only the listed commands are available. */
const LISTED_METHODS = new Set([
  // The driver answers the rest of `Target` itself, on the browser endpoint.
  'Target.setAutoAttach',
  'Target.detachFromTarget',
  'Target.getTargetInfo',
  'Browser.getVersion',
  // Storage of the page's own partition, by origin or storage key.
  'Storage.getStorageKeyForFrame',
  'Storage.getStorageKey',
  'Storage.clearDataForOrigin',
  'Storage.clearDataForStorageKey',
  'Storage.getUsageAndQuota',
  'Storage.overrideQuotaForOrigin',
  'Storage.trackCacheStorageForOrigin',
  'Storage.untrackCacheStorageForOrigin',
  'Storage.trackIndexedDBForOrigin',
  'Storage.untrackIndexedDBForOrigin',
  'Storage.getCookies',
  'Storage.setCookies',
  'Storage.clearCookies',
  'CacheStorage.requestCacheNames',
  'CacheStorage.requestEntries',
  'CacheStorage.requestCachedResponse',
  'CacheStorage.deleteCache',
  'CacheStorage.deleteEntry',
]);

/** Commands inside an allowed domain that reach beyond the page. */
const REFUSED_METHODS = new Set([
  // Downloads of an agent session always go to the directory of the session.
  'Page.setDownloadBehavior',
  // Read through `IO`, which is closed: bodies are fetched with the non-streaming commands.
  'Fetch.takeResponseBodyAsStream',
  'Network.takeResponseBodyForInterceptionAsStream',
  // Loads an address chosen by the client with the credentials of the browser.
  'Network.loadNetworkResource',
  // Takes the renderer down, or the page out of the hands of the driver.
  'Page.crash',
  'Inspector.disable',
  // Changes what the browser does outside the page: code caches, handler and payment prompts.
  'Page.addCompilationCache',
  'Page.produceCompilationCache',
  'Page.clearCompilationCache',
  'Page.setRPHRegistrationMode',
  'Page.setSPCTransactionMode',
]);

/**
 * `IO` is closed, with one exception: a client may read and close a stream that one of its own
 * allowed commands returned (a printed PDF). Handles of anything else are never accepted.
 */
const STREAM_METHODS = new Set(['IO.read', 'IO.close']);

/** The stream handle a command result carries, when the command is one whose stream may be read. */
export function streamHandleOf(method: string, result: unknown): string | null {
  if (method !== 'Page.printToPDF' || typeof result !== 'object' || result === null) return null;
  const handle = (result as { stream?: unknown }).stream;
  return typeof handle === 'string' && handle !== '' && !handle.startsWith('blob:') ? handle : null;
}

/** Parameter names that point a command at another browser context. */
const CONTEXT_PARAMETERS = ['browserContextId'];

export const NOT_AVAILABLE = 'is not available in an agent session';

function refusal(method: string, why?: string): string {
  return `'${method}' ${NOT_AVAILABLE}${why ? `: ${why}` : ''}.`;
}

function stringList(value: unknown): string[] | null {
  return Array.isArray(value) && value.every((entry) => typeof entry === 'string') ? (value as string[]) : null;
}

/** The resolved path of a file that may be attached, or null when it may not. */
function checkedFile(file: string, context: TabCommandContext): string | null {
  if (!file || file.includes('\u0000')) return null;
  const canonical = context.canonical ?? canonicalPath;
  const real = canonical(file);
  const inside = context.uploadDirs.some((dir) => isPathBelow(file, dir, context.platform) && isPathBelow(real, canonical(dir), context.platform));
  return inside ? real : null;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false;
  const prototype = Object.getPrototypeOf(value) as unknown;
  return prototype === Object.prototype || prototype === null;
}

/**
 * The parameters that are forwarded for a command that passed `tabCommandRefusal`. File paths
 * are replaced by the resolved paths that were checked, so the page receives exactly the files
 * the check was made on.
 */
export function forwardedTabParams(method: string, params: Record<string, unknown> | undefined, context: TabCommandContext): Record<string, unknown> | undefined {
  if (method !== 'DOM.setFileInputFiles' || !params) return params;
  const files = stringList(params['files']);
  if (!files) return params;
  const checked = files.map((file) => checkedFile(file, context));
  if (checked.some((file) => file === null)) throw new Error(refusal(method, 'only files uploaded to this session can be attached'));
  return { ...params, files: checked };
}

/**
 * Where a session may have its downloads saved: below its own work directory, in the
 * directory the platform keeps for its downloads, or in a volume directory of the platform.
 * The platform data root is the one the work directory itself lies in.
 */
export function sessionDownloadDirAllowed(
  directory: unknown,
  session: { workDir: string; sessionId: string },
  platform: NodeJS.Platform = hostPlatform,
  canonical: (path: string) => string = canonicalPath,
): boolean {
  if (typeof directory !== 'string' || !directory || directory.includes('\u0000')) return false;
  const paths = platform === 'win32' ? win32 : posix;
  const root = paths.dirname(paths.dirname(paths.resolve(session.workDir)));
  const own = paths.join(root, 'downloads', session.sessionId);
  const volumes = paths.join(root, 'volumes');
  const allowed = (candidate: string, resolve: (path: string) => string): boolean => {
    const target = paths.resolve(candidate);
    if (isPathBelow(target, resolve(session.workDir), platform)) return true;
    if (isPathInside(target, resolve(own), platform)) return true;
    // A volume is one directory directly below the volumes of the platform.
    const volume = paths.dirname(target);
    return isPathInside(volume, resolve(volumes), platform) && isPathInside(resolve(volumes), volume, platform);
  };
  return allowed(directory, (path) => path) && allowed(canonical(directory), canonical);
}

/** Modifier bits of a key event in the protocol. */
const ALT = 1;
const CTRL = 2;
const META = 4;
const SHIFT = 8;

const CLIPBOARD_KEYS: Record<'letter' | 'insert' | 'delete', { keys: readonly string[]; codes: readonly string[]; virtualKeys: readonly number[] }> = {
  // V pastes, C copies, X cuts.
  letter: { keys: ['v', 'c', 'x'], codes: ['keyv', 'keyc', 'keyx'], virtualKeys: [86, 67, 88] },
  insert: { keys: ['insert'], codes: ['insert'], virtualKeys: [45] },
  delete: { keys: ['delete', 'del'], codes: ['delete'], virtualKeys: [46] },
};

/**
 * True for a key event that the page would turn into paste, copy or cut: V, C or X with Ctrl
 * or Cmd (with or without Shift), Shift+Insert, Ctrl+Insert and Shift+Delete. The key is
 * recognised by any of the fields that can name it, for every type of key event. A combination
 * that includes Alt is not one of them (it types a character on several keyboard layouts).
 */
function isClipboardChord(args: Record<string, unknown>): boolean {
  const rawModifiers = args['modifiers'];
  // A modifier field that is not a number is not interpreted: the event is treated as a chord.
  if (rawModifiers !== undefined && (typeof rawModifiers !== 'number' || !Number.isInteger(rawModifiers))) return true;
  const modifiers = (rawModifiers as number | undefined) ?? 0;
  if ((modifiers & ALT) !== 0) return false;
  const ctrlOrMeta = (modifiers & (CTRL | META)) !== 0;
  const shift = (modifiers & SHIFT) !== 0;
  if (!ctrlOrMeta && !shift) return false;
  const text = (name: string): string => (typeof args[name] === 'string' ? (args[name] as string).toLowerCase() : '');
  const key = text('key');
  const code = text('code');
  const virtualKeys = [args['windowsVirtualKeyCode'], args['nativeVirtualKeyCode']];
  const is = (which: keyof typeof CLIPBOARD_KEYS): boolean => {
    const entry = CLIPBOARD_KEYS[which];
    return entry.keys.includes(key) || entry.codes.includes(code) || virtualKeys.some((value) => typeof value === 'number' && entry.virtualKeys.includes(value));
  };
  if (ctrlOrMeta && is('letter')) return true;
  if (is('insert')) return true;
  return shift && is('delete');
}

/**
 * Returns null when the command may be forwarded to the page, or the reason it is refused.
 * The reason is what the client receives as the protocol error.
 */
export function tabCommandRefusal(method: unknown, params: unknown, context: TabCommandContext): string | null {
  if (typeof method !== 'string' || !/^[A-Za-z]+\.[A-Za-z0-9]+$/.test(method)) return refusal(String(method).slice(0, 80));
  const domain = method.slice(0, method.indexOf('.'));
  // Parameters are a plain object or absent; anything else is not looked into and not forwarded.
  if (params !== undefined && !isPlainObject(params)) return refusal(method, 'parameters must be an object');
  const args = params ?? {};

  if (STREAM_METHODS.has(method)) {
    const handle = args['handle'];
    return typeof handle === 'string' && context.streams?.has(handle) === true ? null : refusal(method, 'only a stream returned to this client can be read');
  }
  if (!LISTED_METHODS.has(method) && !PAGE_DOMAINS.has(domain)) return refusal(method);
  if (REFUSED_METHODS.has(method)) return refusal(method);
  for (const name of CONTEXT_PARAMETERS) if (args[name] !== undefined) return refusal(method, `'${name}' cannot be given`);

  switch (method) {
    case 'Target.getTargetInfo':
      // Only the page itself: asking about another target by id is refused.
      return args['targetId'] === undefined ? null : refusal(method, 'only the current page can be described');
    case 'Page.navigate':
      return agentUrlAllowed(args['url']) ? null : refusal(method, 'this address cannot be opened');
    case 'DOM.setFileInputFiles': {
      const files = stringList(args['files']);
      if (!files) return refusal(method, 'files must be a list of paths');
      // An empty list clears the input and names no file.
      return files.every((file) => checkedFile(file, context) !== null) ? null : refusal(method, 'only files uploaded to this session can be attached');
    }
    case 'Input.dispatchKeyEvent': {
      // Editing commands sent along with a key (cut, copy, paste, ...) act on the clipboard
      // of the person; keys themselves are typed as usual.
      const commands = args['commands'];
      if (!(commands === undefined || (Array.isArray(commands) && commands.length === 0))) return refusal(method, 'a key cannot carry editing commands; use Input.insertText to enter text');
      // The same goes for the key combinations that paste, copy or cut.
      return isClipboardChord(args) ? refusal(method, 'this key combination reads or writes the clipboard of the person; use Input.insertText to enter text') : null;
    }
    case 'Input.dispatchDragEvent': {
      const data = args['data'] as { files?: unknown } | undefined;
      const files = data && typeof data === 'object' ? data.files : undefined;
      if (files === undefined || (Array.isArray(files) && files.length === 0)) return null;
      return refusal(method, 'drag data cannot carry files');
    }
    case 'Fetch.continueRequest':
    case 'Network.continueInterceptedRequest':
      // A rewritten request stays on the web.
      return args['url'] === undefined || webUrlOrNull(args['url']) !== null ? null : refusal(method, 'this address cannot be requested');
    default:
      return null;
  }
}
