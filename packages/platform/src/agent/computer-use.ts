import type { SecretScope } from '@bonnie/vault';
import type { BrowserController } from '../engine/controller.js';
import { keyboardShortcut, mouseClick, mouseMove, scroll, typeText } from '../engine/input.js';
import { delay } from '../util/ids.js';

/** One action expressed in viewport coordinates of the screenshot the adapter was shown. */
export type ComputerUseAction =
  | { type: 'click'; x: number; y: number; button?: 'left' | 'middle' | 'right'; clicks?: number }
  | { type: 'move'; x: number; y: number }
  | { type: 'type'; text: string }
  | { type: 'key'; keys: string[] }
  | { type: 'scroll'; x: number; y: number; deltaY: number; deltaX?: number }
  | { type: 'wait'; ms: number }
  | { type: 'done'; success: boolean; result?: unknown; message?: string };

export interface ComputerUseObservation {
  goal: string;
  /** PNG bytes of the viewport. */
  screenshot: Buffer;
  width: number;
  height: number;
  url: string;
  /** Actions taken so far, secrets masked. */
  history: ComputerUseAction[];
}

/**
 * A model that drives the browser by looking at screenshots and answering
 * with coordinate actions. Implementations wrap a specific model service.
 */
export interface ComputerUseAdapter {
  readonly name: string;
  next(observation: ComputerUseObservation): Promise<ComputerUseAction>;
}

/** Replays a fixed list of actions; each entry may be computed from the observation. */
export class MockComputerUseAdapter implements ComputerUseAdapter {
  readonly name = 'mock';
  readonly observations: ComputerUseObservation[] = [];
  private readonly script: Array<ComputerUseAction | ((observation: ComputerUseObservation) => ComputerUseAction)>;

  constructor(script: Array<ComputerUseAction | ((observation: ComputerUseObservation) => ComputerUseAction)>) {
    this.script = [...script];
  }

  async next(observation: ComputerUseObservation): Promise<ComputerUseAction> {
    this.observations.push(observation);
    const entry = this.script[this.observations.length - 1];
    if (!entry) return { type: 'done', success: false, message: 'The script has no more actions.' };
    return typeof entry === 'function' ? entry(observation) : entry;
  }
}

export interface ComputerUseResult {
  success: boolean;
  result: unknown;
  message?: string;
  steps: number;
  actions: ComputerUseAction[];
}

/** Screenshot → action loop for a `ComputerUseAdapter`. */
export async function runComputerUse(options: {
  controller: BrowserController;
  adapter: ComputerUseAdapter;
  scope: SecretScope;
  goal: string;
  maxSteps?: number;
  waitWhilePaused?: () => Promise<void>;
}): Promise<ComputerUseResult> {
  const { controller, adapter, scope } = options;
  const maxSteps = Math.max(1, Math.min(options.maxSteps ?? 25, 200));
  const history: ComputerUseAction[] = [];
  const masked = (action: ComputerUseAction): ComputerUseAction =>
    JSON.parse(scope.mask(JSON.stringify(action))) as ComputerUseAction;

  for (let step = 0; step < maxSteps; step += 1) {
    await options.waitWhilePaused?.();
    const page = controller.requireActivePage();
    const [screenshot, size] = await Promise.all([
      controller.captureScreenshot(page, { format: 'png' }),
      controller.evaluate<{ width: number; height: number; url: string }>(
        page,
        '({ width: innerWidth, height: innerHeight, url: location.href })',
      ),
    ]);
    const action = await adapter.next({
      goal: scope.mask(options.goal),
      screenshot,
      width: size.width,
      height: size.height,
      url: scope.mask(size.url),
      history: [...history],
    });
    history.push(masked(action));
    const send = controller.sender(page);
    switch (action.type) {
      case 'click':
        await mouseClick(send, controller.pointer, action.x, action.y, action.button ?? 'left', action.clicks ?? 1);
        break;
      case 'move':
        await mouseMove(send, controller.pointer, action.x, action.y);
        break;
      case 'type':
        // Placeholders become values only here, bound to the page being typed into.
        await typeText(send, scope.resolve(action.text, size.url));
        break;
      case 'key':
        await keyboardShortcut(send, action.keys);
        break;
      case 'scroll':
        await scroll(send, controller.pointer, { x: action.x, y: action.y, deltaY: action.deltaY, deltaX: action.deltaX });
        break;
      case 'wait':
        await delay(Math.max(0, Math.min(action.ms, 30_000)));
        break;
      case 'done':
        return {
          success: action.success,
          result: action.result === undefined ? null : (JSON.parse(scope.mask(JSON.stringify(action.result))) as unknown),
          message: action.message,
          steps: history.length,
          actions: history,
        };
    }
    await delay(150);
  }
  return { success: false, result: null, message: `The step limit (${maxSteps}) was reached.`, steps: history.length, actions: history };
}
