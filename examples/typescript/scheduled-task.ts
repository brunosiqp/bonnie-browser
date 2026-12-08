// Runs a stored task on a fixed interval and prints the outcome of each run.
//
//   BONNIE_API_KEY=... node scheduled-task.ts <task-id> [minutes] [key=value...]
//
// Stop it with Ctrl+C. For schedules that must survive a restart, start this
// script from the scheduler of the operating system instead and pass --once.
import { Bonnie, BonnieError, NotFoundError } from '@bonnie/sdk';

const args = process.argv.slice(2).filter((arg) => arg !== '--once');
const once = process.argv.includes('--once');
const [taskId, minutesArg, ...pairs] = args;
if (!taskId) {
  console.error('Usage: node scheduled-task.ts <task-id> [minutes] [key=value...] [--once]');
  process.exit(2);
}
const minutes = Number(minutesArg ?? 60);
if (!Number.isFinite(minutes) || minutes <= 0) {
  console.error(`The interval must be a positive number of minutes, got "${minutesArg}".`);
  process.exit(2);
}
const inputs = Object.fromEntries(
  pairs.map((pair) => {
    const eq = pair.indexOf('=');
    return eq > 0 ? [pair.slice(0, eq), pair.slice(eq + 1)] : [pair, ''];
  }),
);

const bonnie = new Bonnie({ baseURL: process.env.BONNIE_API_URL });

async function runOnce(): Promise<void> {
  const startedAt = new Date().toISOString();
  try {
    // `sync` waits for the run, which can take minutes.
    const run = await bonnie.tasks.v2.run(taskId as string, { input_params: inputs, sync: true }, { timeout: 15 * 60_000 });
    console.log(`${startedAt} run ${run.run_id}: ${run.status}`, run.status === 'success' ? (run.result ?? '') : (run.error ?? ''));
  } catch (error) {
    if (error instanceof NotFoundError) {
      console.error(`${startedAt} ${error.message} Check the task id, and that this platform provides stored tasks.`);
      process.exit(1);
    }
    // Anything else (a busy platform, a network hiccup) is retried at the next tick.
    console.error(`${startedAt} run failed: ${error instanceof BonnieError ? error.message : String(error)}`);
  }
}

await runOnce();
if (!once) {
  console.log(`Next run in ${minutes} minute(s).`);
  setInterval(() => void runOnce(), minutes * 60_000);
}
