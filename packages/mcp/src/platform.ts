import type { SessionConfig } from '@bonnie/sdk';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import { MCP_VERSION, compact, guarded, json, resolveClient, type ServerOptions } from './shared.js';

const readOnly = { readOnlyHint: true } as const;
const destructive = { destructiveHint: true, idempotentHint: true } as const;

/** Server that administers the platform: sessions, profiles, recordings, tasks and webhooks. */
export function createPlatformServer(options: ServerOptions = {}): McpServer {
  const bonnie = resolveClient(options);
  const server = new McpServer(
    { name: 'bonnie-platform', version: MCP_VERSION },
    {
      instructions:
        'Administers the Bonnie browser platform: start, list and end sessions; manage profiles, recordings, stored ' +
        'tasks and webhooks. Sessions keep running until ended: call end_session when done.',
    },
  );

  // Sessions

  server.registerTool(
    'create_session',
    {
      title: 'Start a browser session',
      description:
        'Starts a browser session and returns its id, the cdp_url automation libraries connect to, and the live_view_url ' +
        'where a person can watch and take over. The session runs until end_session is called or it times out.',
      inputSchema: {
        initial_url: z.string().optional().describe('Page to open first.'),
        headless: z.boolean().optional().describe('Run without a window. Defaults to false.'),
        profile_name: z.string().optional().describe('Named profile to load (cookies, storage, logins).'),
        persist_profile: z.boolean().optional().describe('Save changes back to the profile when the session ends.'),
        tags: z.array(z.string()).optional().describe('Labels for finding the session later.'),
        recording: z.boolean().optional().describe('Record a video of the session. Defaults to the platform setting.'),
        max_duration_minutes: z.number().positive().optional().describe('End the session after this many minutes.'),
        idle_timeout_minutes: z.number().positive().optional().describe('End the session after this many idle minutes.'),
      },
    },
    guarded(async (args) => {
      const config: SessionConfig = {
        session: compact({
          initial_url: args.initial_url,
          tags: args.tags,
          recording: args.recording === undefined ? undefined : { active: args.recording },
          timeout:
            args.max_duration_minutes === undefined && args.idle_timeout_minutes === undefined
              ? undefined
              : compact({ max_duration: args.max_duration_minutes, idle_timeout: args.idle_timeout_minutes }),
        }),
        browser: compact({
          headless: args.headless === undefined ? undefined : { active: args.headless },
          profile: args.profile_name ? compact({ name: args.profile_name, persist: args.persist_profile }) : undefined,
        }),
      };
      return json(await bonnie.sessions.create(config));
    }),
  );

  server.registerTool(
    'list_sessions',
    {
      title: 'List running sessions',
      description: 'Lists the browser sessions that are running now, with their ids, status and tags.',
      inputSchema: { tags: z.array(z.string()).optional().describe('Only sessions carrying all of these tags.') },
      annotations: readOnly,
    },
    guarded(async (args) => json(await bonnie.sessions.listActive(compact({ tags: args.tags })))),
  );

  server.registerTool(
    'get_session',
    {
      title: 'Get a session',
      description: 'Returns the status, configuration, tags and duration of one session, running or ended.',
      inputSchema: { session_id: z.string().min(1).describe('Id of the session.') },
      annotations: readOnly,
    },
    guarded(async (args) => json(await bonnie.sessions.retrieve(args.session_id))),
  );

  server.registerTool(
    'end_session',
    {
      title: 'End a browser session',
      description: 'Ends a browser session and closes its browser. Its recording, if any, stays available.',
      inputSchema: { session_id: z.string().min(1).describe('Id of the session to end.') },
      annotations: destructive,
    },
    guarded(async (args) => json(await bonnie.sessions.delete(args.session_id))),
  );

  // Profiles

  server.registerTool(
    'list_profiles',
    {
      title: 'List profiles',
      description: 'Lists the stored browser profiles (saved cookies, storage and logins).',
      inputSchema: {},
      annotations: readOnly,
    },
    guarded(async () => json(await bonnie.profiles.list())),
  );

  server.registerTool(
    'get_profile',
    {
      title: 'Get a profile',
      description: 'Returns one stored profile by name.',
      inputSchema: { name: z.string().min(1).describe('Name of the profile.') },
      annotations: readOnly,
    },
    guarded(async (args) => json(await bonnie.profiles.retrieve(args.name))),
  );

  server.registerTool(
    'save_profile',
    {
      title: 'Save a session as a profile',
      description:
        'Saves the browser state of a running session under a profile name. The state is written when the session ends.',
      inputSchema: {
        name: z.string().min(1).max(120).describe('Name of the profile: letters, digits, spaces, dots, dashes, underscores.'),
        session_id: z.string().min(1).describe('Running session whose state is saved.'),
        description: z.string().max(2000).optional().describe('What the profile is for.'),
      },
    },
    guarded(async (args) =>
      json(
        await bonnie.profiles.create(
          compact({ name: args.name, session_id: args.session_id, description: args.description, source: 'session' as const }),
        ),
      ),
    ),
  );

  server.registerTool(
    'delete_profile',
    {
      title: 'Delete a profile',
      description: 'Deletes a stored profile. Sessions already running with it are not affected.',
      inputSchema: { name: z.string().min(1).describe('Name of the profile.') },
      annotations: destructive,
    },
    guarded(async (args) => json(await bonnie.profiles.delete(args.name))),
  );

  // Recordings

  server.registerTool(
    'list_recordings',
    {
      title: 'List recordings of a session',
      description: 'Lists the recordings of a session with their size, duration and download link.',
      inputSchema: { session_id: z.string().min(1).describe('Id of the session.') },
      annotations: readOnly,
    },
    guarded(async (args) => json(await bonnie.sessions.recordings.list(args.session_id))),
  );

  server.registerTool(
    'pause_recording',
    {
      title: 'Pause recording',
      description: 'Pauses the recording of a running session, for example while sensitive data is on screen.',
      inputSchema: { session_id: z.string().min(1).describe('Id of the session.') },
    },
    guarded(async (args) => json(await bonnie.sessions.recordings.pause(args.session_id))),
  );

  server.registerTool(
    'resume_recording',
    {
      title: 'Resume recording',
      description: 'Resumes a paused recording.',
      inputSchema: { session_id: z.string().min(1).describe('Id of the session.') },
    },
    guarded(async (args) => json(await bonnie.sessions.recordings.resume(args.session_id))),
  );

  server.registerTool(
    'delete_recording',
    {
      title: 'Delete a recording',
      description: 'Deletes one recording of a session.',
      inputSchema: {
        session_id: z.string().min(1).describe('Id of the session.'),
        recording_id: z.string().min(1).describe('Id of the recording, from list_recordings.'),
      },
      annotations: destructive,
    },
    guarded(async (args) => json(await bonnie.sessions.recordings.delete(args.session_id, args.recording_id))),
  );

  // Tasks

  server.registerTool(
    'list_tasks',
    {
      title: 'List stored tasks',
      description: 'Lists the stored tasks (reusable automations) with their ids, names and descriptions.',
      inputSchema: {
        page: z.number().int().min(1).optional().describe('Page number, starting at 1.'),
        limit: z.number().int().min(1).max(100).optional().describe('Tasks per page.'),
      },
      annotations: readOnly,
    },
    guarded(async (args) => json(await bonnie.tasks.list(compact({ page: args.page, limit: args.limit })))),
  );

  server.registerTool(
    'get_task',
    {
      title: 'Get a stored task',
      description: 'Returns one stored task with its latest code.',
      inputSchema: { task_id: z.string().min(1).describe('Id of the task, from list_tasks.') },
      annotations: readOnly,
    },
    guarded(async (args) => json(await bonnie.tasks.retrieve(args.task_id))),
  );

  server.registerTool(
    'create_task',
    {
      title: 'Create a stored task',
      description: 'Creates a stored task from TypeScript code. Run it with run_task.',
      inputSchema: {
        name: z.string().min(1).describe('Name of the task.'),
        code: z.string().optional().describe('TypeScript source of the task.'),
        description: z.string().optional().describe('What the task does.'),
      },
    },
    guarded(async (args) =>
      json(await bonnie.tasks.create(compact({ name: args.name, code: args.code, description: args.description }))),
    ),
  );

  server.registerTool(
    'run_task',
    {
      title: 'Run a stored task',
      description:
        'Runs a stored task by id with the given inputs. By default it waits for the run to finish and returns its ' +
        'result; with wait set to false it returns a run_id for get_task_run.',
      inputSchema: {
        task_id: z.string().min(1).describe('Id of the task, from list_tasks.'),
        inputs: z.record(z.string(), z.unknown()).optional().describe('Input values of the task, by name.'),
        session_id: z.string().optional().describe('Run inside this existing session.'),
        wait: z.boolean().optional().describe('Wait for the run to finish. Defaults to true.'),
      },
    },
    guarded(async (args) =>
      json(
        await bonnie.tasks.v2.run(
          args.task_id,
          compact({ input_params: args.inputs ?? {}, session_id: args.session_id, sync: args.wait ?? true }),
          // A run may take minutes; do not cut it at the default timeout.
          { timeout: 15 * 60_000 },
        ),
      ),
    ),
  );

  server.registerTool(
    'get_task_run',
    {
      title: 'Get the state of a task run',
      description: 'Returns the state and result of a run started with run_task.',
      inputSchema: { run_id: z.string().min(1).describe('Run id returned by run_task.') },
      annotations: readOnly,
    },
    guarded(async (args) => json(await bonnie.tasks.v2.runStatus(args.run_id))),
  );

  server.registerTool(
    'delete_task',
    {
      title: 'Delete a stored task',
      description: 'Deletes a stored task with all of its versions.',
      inputSchema: { task_id: z.string().min(1).describe('Id of the task.') },
      annotations: destructive,
    },
    guarded(async (args) => json(await bonnie.tasks.delete(args.task_id))),
  );

  // Webhooks

  server.registerTool(
    'list_webhooks',
    {
      title: 'List webhooks',
      description: 'Lists the registered webhook endpoints. Signing secrets are not included.',
      inputSchema: {},
      annotations: readOnly,
    },
    guarded(async () => json(await bonnie.webhooks.list())),
  );

  server.registerTool(
    'create_webhook',
    {
      title: 'Register a webhook',
      description:
        'Registers an HTTP endpoint that receives signed event deliveries. The answer carries the signing secret once; ' +
        'store it to verify the signature of each delivery.',
      inputSchema: {
        url: z.string().min(1).describe('Endpoint that receives the deliveries.'),
        events: z.array(z.string().min(1)).min(1).describe('Event types to deliver, for example session.completed.'),
        description: z.string().optional().describe('What the endpoint is for.'),
      },
    },
    guarded(async (args) =>
      json(await bonnie.webhooks.create(compact({ url: args.url, subscribed_events: args.events, description: args.description }))),
    ),
  );

  server.registerTool(
    'update_webhook',
    {
      title: 'Update a webhook',
      description: 'Changes the URL, the events or the enabled state of a webhook.',
      inputSchema: {
        webhook_id: z.string().min(1).describe('Id of the webhook.'),
        url: z.string().min(1).optional().describe('New endpoint.'),
        events: z.array(z.string().min(1)).min(1).optional().describe('New list of event types.'),
        description: z.string().optional().describe('New description.'),
        enabled: z.boolean().optional().describe('Deliver events (true) or hold them back (false).'),
      },
    },
    guarded(async (args) =>
      json(
        await bonnie.webhooks.update(
          args.webhook_id,
          compact({ url: args.url, subscribed_events: args.events, description: args.description, enabled: args.enabled }),
        ),
      ),
    ),
  );

  server.registerTool(
    'delete_webhook',
    {
      title: 'Delete a webhook',
      description: 'Removes a webhook; no further events are delivered to it.',
      inputSchema: { webhook_id: z.string().min(1).describe('Id of the webhook.') },
      annotations: destructive,
    },
    guarded(async (args) => json(await bonnie.webhooks.delete(args.webhook_id))),
  );

  server.registerTool(
    'test_webhook',
    {
      title: 'Send a test delivery',
      description: 'Sends a sample event of the given type to a webhook, to check that the endpoint receives and verifies it.',
      inputSchema: {
        webhook_id: z.string().min(1).describe('Id of the webhook.'),
        event_type: z.string().min(1).describe('Event type of the sample, for example session.completed.'),
      },
    },
    guarded(async (args) => json(await bonnie.webhooks.test(args.webhook_id, { event_type: args.event_type }))),
  );

  return server;
}
