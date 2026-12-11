import { realpathSync } from 'node:fs';
import path from 'node:path';
import { PROTOCOL_NAVIGATION_SCHEMES, checkNavigationUrl } from '../engine/navigation-policy.js';

/**
 * Method policy for DevTools Protocol messages that come from outside the
 * platform. A protocol connection is full control of the session, and only of
 * the session: the browser runs with the rights of the person who started the
 * platform, so a message may not name a place on the host outside the
 * session's own directories, and may not load a local file or a page of the
 * browser itself.
 *
 * Every client message is parsed, checked and written out again before it is
 * forwarded, so what the browser reads is exactly what was checked.
 */

export interface CdpPolicyContext {
  /** Directory the downloads of the session are confined to. */
  downloadsDir: string;
  /**
   * Directories a client may take files from, by the name a session-relative
   * path starts with (`uploads/report.pdf`). A relative path that starts with
   * none of the names is looked up in `uploads`.
   */
  fileRoots: Readonly<Record<string, string>>;
}

export type CdpPolicyDecision =
  /** Hand `message` to the browser. */
  | { action: 'forward'; message: string }
  /** Do not forward; answer the client with `reply`. */
  | { action: 'reject'; reply: string };

/** Protocol error code used for a refused command (the generic server error). */
export const POLICY_ERROR_CODE = -32000;

const MAX_NESTING = 4;
const MAX_FILES = 1000;

type Json = Record<string, unknown>;

function isRecord(value: unknown): value is Json {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

class Refusal extends Error {}

// ------------------------------------------------------------------ files

function isInside(root: string, candidate: string): boolean {
  const fold = (value: string): string => (process.platform === 'win32' ? value.toLowerCase() : value);
  const base = fold(root);
  const target = fold(candidate);
  if (target === base) return true;
  return target.startsWith(base.endsWith(path.sep) ? base : base + path.sep);
}

function realPath(target: string): string | null {
  try {
    return realpathSync.native(target);
  } catch {
    return null;
  }
}

const DEVICE_NAME = /^(?:con|prn|aux|nul|conin\$|conout\$|com[0-9¹²³]|lpt[0-9¹²³])$/i;

/**
 * Whether a path segment is one of the device names Windows reserves in every
 * directory (`NUL`, `COM1`, `con.txt`, `LPT1 .log`, ...). Such a name opens a
 * device, not a file, whatever directory and extension it is written with.
 */
export function isReservedDeviceName(segment: string): boolean {
  // Windows ignores what follows the first dot or colon, and trailing spaces.
  const base = (segment.split(/[.:]/)[0] ?? '').trimEnd();
  return DEVICE_NAME.test(base);
}

/**
 * Resolves a path named by a client to a file inside one of the session's
 * directories. Returns the real path (every link followed), or null when the
 * path is outside those directories, crosses a link that leaves them, or does
 * not exist. A path that is not inside a root as written is refused before the
 * file system is consulted.
 */
export function resolveSessionFile(input: unknown, roots: Readonly<Record<string, string>>): string | null {
  if (typeof input !== 'string' || input === '' || input.length > 4096 || input.includes('\0')) return null;
  // Decided on the text alone: on Windows a device name is never looked up.
  if (process.platform === 'win32') {
    const afterDrive = /^[A-Za-z]:/.test(input) ? input.slice(2) : input;
    if (afterDrive.split(/[\\/]+/).some(isReservedDeviceName)) return null;
  }
  const entries = Object.entries(roots).map(([name, dir]) => [name, path.resolve(dir)] as const);
  let candidate: string;
  let allowed: Array<readonly [string, string]>;
  if (path.isAbsolute(input) || /^[A-Za-z]:/.test(input)) {
    candidate = path.resolve(input);
    allowed = entries;
  } else {
    const segments = input.split(/[\\/]+/).filter((segment) => segment !== '' && segment !== '.');
    const named = entries.find(([name]) => name === segments[0]);
    const root = named ?? entries.find(([name]) => name === 'uploads');
    if (!root) return null;
    candidate = path.resolve(root[1], ...(named ? segments.slice(1) : segments));
    allowed = [root];
  }
  const lexical = allowed.filter(([, dir]) => candidate !== dir && isInside(dir, candidate));
  if (lexical.length === 0) return null;
  const real = realPath(candidate);
  if (real === null) return null;
  for (const [, dir] of lexical) {
    const realRoot = realPath(dir);
    if (realRoot !== null && real !== realRoot && isInside(realRoot, real)) return real;
  }
  return null;
}

function sessionFiles(method: string, value: unknown, context: CdpPolicyContext): string[] {
  if (!Array.isArray(value) || value.length > MAX_FILES) throw new Refusal(`${method}: files must be a list of paths.`);
  return value.map((entry) => {
    const resolved = resolveSessionFile(entry, context.fileRoots);
    if (resolved === null) {
      throw new Refusal(
        `${method}: a file must be inside the session's upload directory. Upload it first and use the path the upload returns.`,
      );
    }
    return resolved;
  });
}

// ------------------------------------------------------------------ rules

function requireParams(method: string, message: Json): Json {
  if (!isRecord(message['params'])) throw new Refusal(`${method}: params must be an object.`);
  return message['params'];
}

function navigable(method: string, value: unknown): string {
  const check = checkNavigationUrl(value, PROTOCOL_NAVIGATION_SCHEMES);
  if (!check.ok) throw new Refusal(`${method}: ${check.reason}`);
  return check.url;
}

type Rule = (method: string, message: Json, context: CdpPolicyContext, depth: number) => Json;

const refuse =
  (why: string): Rule =>
  (method) => {
    throw new Refusal(`${method} is not available through the gateway: ${why}`);
  };

/**
 * Downloads always land in the session's own directory, whatever directory
 * the client named. The browser's default behaviour saves to the downloads
 * folder of the person who runs the platform, so asking for it is answered
 * with saving into the session directory instead.
 */
const confineDownloads: Rule = (method, message, context) => {
  const params = requireParams(method, message);
  const { downloadPath: _ignored, ...rest } = params;
  const behavior = params['behavior'];
  if (behavior === 'default') return { ...message, params: { ...rest, behavior: 'allow', downloadPath: context.downloadsDir } };
  const saves = behavior === 'allow' || behavior === 'allowAndName';
  return { ...message, params: saves ? { ...rest, downloadPath: context.downloadsDir } : rest };
};

/** The address must be one that web content can have. */
const urlParam =
  (options: { optional?: boolean; emptyIsBlank?: boolean } = {}): Rule =>
  (method, message) => {
    const params = requireParams(method, message);
    const url = params['url'];
    if (url === undefined && options.optional) return message;
    if (url === '' && options.emptyIsBlank) return message;
    return { ...message, params: { ...params, url: navigable(method, url) } };
  };

const filesParam =
  (options: { optional?: boolean } = {}): Rule =>
  (method, message, context) => {
    const params = requireParams(method, message);
    if (params['files'] === undefined && options.optional) return message;
    return { ...message, params: { ...params, files: sessionFiles(method, params['files'], context) } };
  };

const dragFiles: Rule = (method, message, context) => {
  const params = requireParams(method, message);
  const data = params['data'];
  if (!isRecord(data) || data['files'] === undefined) return message;
  return { ...message, params: { ...params, data: { ...data, files: sessionFiles(method, data['files'], context) } } };
};

/** The legacy envelope: the message inside it is held to the same policy. */
const wrappedMessage: Rule = (method, message, context, depth) => {
  const params = requireParams(method, message);
  if (typeof params['message'] !== 'string') throw new Refusal(`${method}: message must be a string.`);
  if (depth >= MAX_NESTING) throw new Refusal(`${method}: messages are nested too deeply.`);
  let inner: unknown;
  try {
    inner = JSON.parse(params['message']);
  } catch {
    throw new Refusal(`${method}: message must be valid JSON.`);
  }
  if (!isRecord(inner) || typeof inner['method'] !== 'string') {
    throw new Refusal(`${method}: message must be a protocol command.`);
  }
  return { ...message, params: { ...params, message: JSON.stringify(check(inner, context, depth + 1)) } };
};

/**
 * The restricted methods. Everything that is not listed here is forwarded
 * unchanged: the session belongs to the client.
 */
const RULES: ReadonlyMap<string, Rule> = new Map<string, Rule>([
  ['Browser.setDownloadBehavior', confineDownloads],
  ['Page.setDownloadBehavior', confineDownloads],

  ['DOM.setFileInputFiles', filesParam()],
  ['Page.handleFileChooser', filesParam({ optional: true })],
  ['Input.dispatchDragEvent', dragFiles],

  ['Page.navigate', urlParam()],
  ['Target.createTarget', urlParam({ emptyIsBlank: true })],
  ['Network.loadNetworkResource', urlParam()],
  ['Fetch.continueRequest', urlParam({ optional: true })],
  ['Network.continueInterceptedRequest', urlParam({ optional: true })],

  ['Target.sendMessageToTarget', wrappedMessage],

  ['Target.exposeDevToolsProtocol', refuse('it would hand the protocol to the pages of the session.')],
  ['Target.setRemoteLocations', refuse('it reaches browsers outside the session.')],
  ['Extensions.loadUnpacked', refuse('it reads a directory of the host. Install extensions through the extensions API.')],
  ['Browser.getBrowserCommandLine', refuse('it describes the host, not the session.')],
]);

/**
 * Whole domains that act on the host or on other devices rather than on the
 * session. Every method of these is refused, including ones added later.
 */
const REFUSED_DOMAINS: ReadonlyMap<string, Rule> = new Map<string, Rule>([
  ['PWA', refuse('it installs and launches applications on the host.')],
  ['Tethering', refuse('it opens listening ports on the host.')],
  ['Cast', refuse('it reaches other devices on the network.')],
  ['SystemInfo', refuse('it describes the host and its processes, not the session.')],
]);

/** Names of the methods the policy restricts, for documentation and tests. */
export const RESTRICTED_METHODS: readonly string[] = [...RULES.keys()];
/** Names of the domains the policy refuses as a whole. */
export const REFUSED_DOMAIN_NAMES: readonly string[] = [...REFUSED_DOMAINS.keys()];

function check(message: Json, context: CdpPolicyContext, depth: number): Json {
  const method = message['method'];
  if (typeof method !== 'string') return message;
  const dot = method.indexOf('.');
  const rule = RULES.get(method) ?? (dot > 0 ? REFUSED_DOMAINS.get(method.slice(0, dot)) : undefined);
  return rule ? rule(method, message, context, depth) : message;
}

/**
 * Checks one message of an external client. The decision is either the text
 * to forward to the browser or the protocol error to answer with.
 */
export function applyCdpPolicy(raw: string, context: CdpPolicyContext): CdpPolicyDecision {
  let message: unknown;
  try {
    message = JSON.parse(raw);
  } catch {
    return { action: 'reject', reply: JSON.stringify({ error: { code: -32700, message: 'Message must be a valid JSON' } }) };
  }
  if (!isRecord(message)) {
    return { action: 'reject', reply: JSON.stringify({ error: { code: -32700, message: 'Message must be a valid JSON' } }) };
  }
  try {
    return { action: 'forward', message: JSON.stringify(check(message, context, 0)) };
  } catch (error) {
    if (!(error instanceof Refusal)) throw error;
    const id = message['id'];
    const sessionId = message['sessionId'];
    return {
      action: 'reject',
      reply: JSON.stringify({
        ...(typeof id === 'number' ? { id } : {}),
        error: { code: POLICY_ERROR_CODE, message: error.message },
        ...(typeof sessionId === 'string' ? { sessionId } : {}),
      }),
    };
  }
}
