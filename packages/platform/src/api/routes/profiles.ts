import { ApiError } from '../../errors.js';
import { ProfileCreateSchema } from '../../schema/requests.js';
import { ProfileListResponseSchema, ProfileResponseSchema, SuccessResponseSchema } from '../../schema/responses.js';
import type { ProfileRecord } from '../../store/store.js';
import { defineRoute, type RouteDefinition } from '../route.js';

const TAG = 'Profiles';

function item(profile: ProfileRecord): Record<string, unknown> {
  return {
    name: profile.name,
    ...(profile.description ? { description: profile.description } : {}),
    source: profile.source,
    ...(profile.sessionId ? { session_id: profile.sessionId } : {}),
    status: profile.status,
    created_at: profile.createdAt,
  };
}

export function profileRoutes(): RouteDefinition[] {
  return [
    defineRoute({
      method: 'POST',
      path: '/v1/profiles',
      summary: 'Create a profile from a running session',
      tag: TAG,
      scope: 'profiles:write',
      // The profile is a copy of the cookies and storage of that session, taken when it ends.
      alsoRequires: ['sessions:write'],
      body: ProfileCreateSchema,
      response: { schema: SuccessResponseSchema },
      handler: ({ body, key, raw }, context) => {
        if (!body.session_id) {
          throw ApiError.badRequest('session_id is required: a profile is created from a running session.');
        }
        if (context.store.getProfile(body.name)) {
          throw ApiError.conflict(`Profile "${body.name}" already exists.`);
        }
        if (context.engine.isProfileLocked(body.name)) {
          throw ApiError.conflict(`Profile "${body.name}" is in use by a running session.`);
        }
        // The browser state is copied when the session ends; until then the profile is pending.
        context.engine.requestProfileSave(body.session_id, body.name);
        context.store.upsertProfile({
          name: body.name,
          description: body.description ?? null,
          source: 'session',
          sessionId: body.session_id,
          status: 'pending',
        });
        context.store.audit({ actor: key?.id, action: 'profile.create', target: body.name, remoteAddress: raw.ip });
        return { data: { status: 'success' } };
      },
    }),

    defineRoute({
      method: 'GET',
      path: '/v1/profiles',
      summary: 'List profiles',
      tag: TAG,
      scope: 'profiles:read',
      response: { schema: ProfileListResponseSchema },
      handler: (_request, context) => {
        const items = context.store.listProfiles().map(item);
        return { data: { count: items.length, items } };
      },
    }),

    defineRoute({
      method: 'GET',
      path: '/v1/profiles/:name',
      summary: 'Get a profile',
      tag: TAG,
      scope: 'profiles:read',
      response: { schema: ProfileResponseSchema },
      handler: ({ params }, context) => {
        const profile = context.store.getProfile(params['name'] ?? '');
        if (!profile) throw ApiError.notFound('Profile not found.');
        return { data: item(profile) };
      },
    }),

    defineRoute({
      method: 'DELETE',
      path: '/v1/profiles/:name',
      summary: 'Delete a profile',
      tag: TAG,
      scope: 'profiles:write',
      response: { schema: SuccessResponseSchema },
      handler: async ({ params, key, raw }, context) => {
        const name = params['name'] ?? '';
        if (!context.store.getProfile(name)) throw ApiError.notFound('Profile not found.');
        if (context.engine.isProfileLocked(name)) {
          throw ApiError.conflict(`Profile "${name}" is in use by a running session.`);
        }
        await context.engine.profiles.remove(name);
        context.store.deleteProfile(name);
        context.store.audit({ actor: key?.id, action: 'profile.delete', target: name, remoteAddress: raw.ip });
        return { data: { status: 'success' } };
      },
    }),
  ];
}
