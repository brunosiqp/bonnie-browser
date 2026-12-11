import { z } from 'zod';
import { ApiError } from '../../errors.js';
import { CREDENTIAL_METHODS, CredentialSchema, LoginConfigSchema, type ApplicationRecord, type AuthFlowRecord, type IdentityRecord } from '../../identities/model.js';
import { defineRoute, type ApiContext, type RouteDefinition } from '../route.js';
import { SESSION_VIEW_CONDITION, requireSessionAccess } from '../session-scopes.js';

const APPLICATIONS = 'Applications';
const IDENTITIES = 'Identities';

const ApplicationCreateSchema = z.object({
  source: z.string().min(1).max(2000),
  name: z.string().min(1).max(200).optional(),
  description: z.string().max(2000).optional(),
});

const AuthFlowSchema = z.object({
  name: z.string().min(1).max(200),
  description: z.string().max(2000).optional(),
  is_recommended: z.boolean().optional(),
  methods: z.array(z.enum(CREDENTIAL_METHODS)).min(1).max(10),
  custom_fields: z.array(z.object({ name: z.string().min(1).max(100) })).max(50).optional(),
  login: LoginConfigSchema.optional(),
});

const IdentityCreateSchema = z.object({
  name: z.string().min(1).max(200).optional(),
  source: z.string().min(1).max(2000),
  credentials: z.array(CredentialSchema).max(10).optional(),
  metadata: z.record(z.string(), z.unknown()).optional(),
  application_id: z.string().optional(),
  application_name: z.string().max(200).optional(),
  application_description: z.string().max(2000).optional(),
  auth_flow_id: z.string().optional(),
  /** Log in right away to check the credentials. */
  validate: z.boolean().optional(),
});

const IdentityUpdateSchema = z.object({
  name: z.string().min(1).max(200).optional(),
  metadata: z.record(z.string(), z.unknown()).optional(),
  credentials: z.array(CredentialSchema).max(10).optional(),
});

const SearchQuerySchema = z.object({ search: z.string().max(200).optional() });
const AsyncQuerySchema = z.object({ async: z.enum(['true', 'false']).optional() });

function application(record: ApplicationRecord, context: ApiContext): Record<string, unknown> {
  const summary = context.identities.applicationSummary(record);
  return {
    id: record.id,
    name: record.name,
    url: record.url,
    description: record.description,
    identity_count: summary.identityCount,
    auth_methods: summary.authMethods,
    created_at: record.createdAt,
    updated_at: record.updatedAt,
  };
}

function authFlow(record: AuthFlowRecord): Record<string, unknown> {
  return {
    id: record.id,
    application_id: record.applicationId,
    name: record.name,
    description: record.description,
    is_recommended: record.isRecommended,
    methods: record.methods,
    custom_fields: record.customFields,
    login: record.login,
    created_at: record.createdAt,
    updated_at: record.updatedAt,
  };
}

/** Public view of an identity. Credentials never leave the vault. */
function identity(record: IdentityRecord): Record<string, unknown> {
  return {
    id: record.id,
    name: record.name,
    source: record.source,
    status: record.status,
    application_id: record.applicationId,
    auth_flow_id: record.authFlowId,
    credential_types: record.credentialTypes,
    metadata: record.metadata,
    error: record.error,
    last_authenticated_at: record.lastAuthenticatedAt,
    created_at: record.createdAt,
    updated_at: record.updatedAt,
  };
}

const id = (params: Record<string, string>, name: string): string => params[name] ?? '';

export function identityRoutes(): RouteDefinition[] {
  return [
    defineRoute({
      method: 'POST',
      path: '/v1/applications',
      summary: 'Register an application identities can log in to',
      tag: APPLICATIONS,
      scope: 'identities:write',
      body: ApplicationCreateSchema,
      handler: ({ body }, context) => ({ data: application(context.identities.createApplication(body), context) }),
    }),
    defineRoute({
      method: 'GET',
      path: '/v1/applications',
      summary: 'List applications',
      tag: APPLICATIONS,
      scope: 'identities:read',
      query: SearchQuerySchema,
      handler: ({ query }, context) => {
        const items = context.identities.listApplications(query.search).map((item) => application(item, context));
        return { data: { count: items.length, items } };
      },
    }),
    defineRoute({
      method: 'GET',
      path: '/v1/applications/:applicationId',
      summary: 'Get an application',
      tag: APPLICATIONS,
      scope: 'identities:read',
      handler: ({ params }, context) => ({
        data: application(context.identities.requireApplication(id(params, 'applicationId')), context),
      }),
    }),
    defineRoute({
      method: 'DELETE',
      path: '/v1/applications/:applicationId',
      summary: 'Delete an application with its identities and auth flows',
      tag: APPLICATIONS,
      scope: 'identities:write',
      handler: async ({ params }, context) => {
        await context.identities.deleteApplication(id(params, 'applicationId'));
        return { data: { status: 'success' } };
      },
    }),
    defineRoute({
      method: 'GET',
      path: '/v1/applications/:applicationId/identities',
      summary: 'List the identities of an application',
      tag: APPLICATIONS,
      scope: 'identities:read',
      query: SearchQuerySchema,
      handler: ({ params, query }, context) => {
        const app = context.identities.requireApplication(id(params, 'applicationId'));
        const items = context.identities.listIdentities(app.id, { search: query.search }).map(identity);
        return { data: { count: items.length, items } };
      },
    }),
    defineRoute({
      method: 'GET',
      path: '/v1/applications/:applicationId/auth-flows',
      summary: 'List the auth flows of an application',
      tag: APPLICATIONS,
      scope: 'identities:read',
      handler: ({ params }, context) => {
        const app = context.identities.requireApplication(id(params, 'applicationId'));
        const items = context.identities.listAuthFlows(app.id).map(authFlow);
        return { data: { count: items.length, items } };
      },
    }),
    defineRoute({
      method: 'POST',
      path: '/v1/applications/:applicationId/auth-flows',
      summary: 'Create an auth flow',
      tag: APPLICATIONS,
      scope: 'identities:write',
      body: AuthFlowSchema,
      handler: ({ params, body }, context) => ({
        data: authFlow(context.identities.createAuthFlow(id(params, 'applicationId'), body)),
      }),
    }),
    defineRoute({
      method: 'PATCH',
      path: '/v1/applications/:applicationId/auth-flows/:authFlowId',
      summary: 'Update an auth flow',
      tag: APPLICATIONS,
      scope: 'identities:write',
      body: AuthFlowSchema.partial(),
      handler: ({ params, body }, context) => ({
        data: authFlow(context.identities.updateAuthFlow(id(params, 'applicationId'), id(params, 'authFlowId'), body)),
      }),
    }),
    defineRoute({
      method: 'DELETE',
      path: '/v1/applications/:applicationId/auth-flows/:authFlowId',
      summary: 'Delete an auth flow',
      tag: APPLICATIONS,
      scope: 'identities:write',
      handler: ({ params }, context) => {
        context.identities.deleteAuthFlow(id(params, 'applicationId'), id(params, 'authFlowId'));
        return { data: { status: 'success' } };
      },
    }),
    defineRoute({
      method: 'POST',
      path: '/v1/applications/:applicationId/tokens',
      summary: 'Mint a link a person can use to connect their own account',
      tag: APPLICATIONS,
      scope: 'identities:write',
      body: z.object({ callbackUrl: z.string().min(1).max(2000) }),
      handler: ({ params, body }, context) => {
        const minted = context.identities.createConnectToken(id(params, 'applicationId'), body.callbackUrl);
        return { data: { token: minted.token, expires_at: minted.expiresAt } };
      },
    }),

    defineRoute({
      method: 'POST',
      path: '/v1/identities',
      summary: 'Create an identity; its credentials are stored in the vault',
      tag: IDENTITIES,
      scope: 'identities:write',
      body: IdentityCreateSchema,
      handler: async ({ body, key }, context) => {
        const created = await context.identities.createIdentity(
          {
            name: body.name,
            source: body.source,
            credentials: body.credentials,
            metadata: body.metadata,
            applicationId: body.application_id,
            applicationName: body.application_name,
            applicationDescription: body.application_description,
            authFlowId: body.auth_flow_id,
          },
          key?.id ?? null,
        );
        if (!body.validate) return { data: identity(created) };
        const result = await context.identities.authenticate(created.id, { actor: key?.id ?? null });
        return {
          data: {
            ...identity(context.identities.requireIdentity(created.id)),
            authentication: { status: result.status, method: result.method, error: result.error },
          },
        };
      },
    }),
    defineRoute({
      method: 'GET',
      path: '/v1/identities/:identityId',
      summary: 'Get an identity',
      tag: IDENTITIES,
      scope: 'identities:read',
      handler: ({ params }, context) => ({ data: identity(context.identities.requireIdentity(id(params, 'identityId'))) }),
    }),
    defineRoute({
      method: 'PUT',
      path: '/v1/identities/:identityId',
      summary: 'Update an identity or replace its credentials',
      tag: IDENTITIES,
      scope: 'identities:write',
      body: IdentityUpdateSchema,
      handler: async ({ params, body, key }, context) => ({
        data: identity(await context.identities.updateIdentity(id(params, 'identityId'), body, key?.id ?? null)),
      }),
    }),
    defineRoute({
      method: 'DELETE',
      path: '/v1/identities/:identityId',
      summary: 'Delete an identity and everything stored for it',
      tag: IDENTITIES,
      scope: 'identities:write',
      handler: async ({ params, key }, context) => {
        await context.identities.deleteIdentity(id(params, 'identityId'), key?.id ?? null);
        return { data: { status: 'success' } };
      },
    }),
    defineRoute({
      method: 'POST',
      path: '/v1/identities/:identityId/reauthenticate',
      summary: 'Log the identity in again, ignoring the stored browser state',
      tag: IDENTITIES,
      scope: 'identities:write',
      query: AsyncQuerySchema,
      handler: async ({ params, query, key }, context) => {
        const result = await context.identities.authenticate(id(params, 'identityId'), {
          force: true,
          actor: key?.id ?? null,
          async: query.async === 'true',
        });
        return {
          data: {
            ...identity(context.identities.requireIdentity(result.identityId)),
            authentication: { status: result.status, method: result.method, error: result.error, session_id: result.sessionId },
          },
        };
      },
    }),

    defineRoute({
      method: 'POST',
      path: '/v1/identities/dynamic/start/:session_id',
      summary: 'Start logging an identity in inside a running session',
      tag: IDENTITIES,
      scope: 'identities:write',
      // The login is carried out in a session that already exists.
      alsoRequires: ['sessions:interact'],
      body: z.object({ identity_id: z.string().min(1) }),
      handler: ({ params, body, key }, context) => {
        context.identities.startDynamicLogin(id(params, 'session_id'), body.identity_id, key?.id ?? null);
        return { data: dynamicState(context, id(params, 'session_id')) };
      },
    }),
    defineRoute({
      method: 'GET',
      path: '/v1/identities/dynamic/state/:session_id',
      summary: 'State of the login running in a session',
      tag: IDENTITIES,
      scope: 'identities:read',
      // What a login is doing in a session is part of what that session shows.
      conditionalScopes: SESSION_VIEW_CONDITION,
      handler: ({ params, key }, context) => {
        requireSessionAccess(context, key, id(params, 'session_id'), 'sessions:view');
        return { data: dynamicState(context, id(params, 'session_id')) };
      },
    }),
    defineRoute({
      method: 'POST',
      path: '/v1/identities/dynamic/resolve/:session_id',
      summary: 'Deliver the code or approval a login is waiting for',
      tag: IDENTITIES,
      scope: 'identities:write',
      // The code is typed into the session.
      alsoRequires: ['sessions:interact'],
      body: z.object({ code: z.string().min(1).max(64).optional(), approved: z.boolean().optional() }),
      handler: ({ params, body }, context) => {
        const state = context.identities.dynamicLoginState(id(params, 'session_id'));
        if (!state) throw ApiError.notFound('No login was started in this session.');
        if (!context.identities.signal(state.identityId, body)) throw ApiError.conflict('The login is not waiting for input.');
        return { data: { status: 'success' } };
      },
    }),
    defineRoute({
      method: 'POST',
      path: '/v1/identities/dynamic/finalize/:session_id',
      summary: 'Wait for the login in a session to finish and report the outcome',
      tag: IDENTITIES,
      scope: 'identities:write',
      conditionalScopes: SESSION_VIEW_CONDITION,
      body: z.object({ timeout: z.number().min(0).max(600).optional() }).optional(),
      handler: async ({ params, body, key }, context) => {
        const sessionId = id(params, 'session_id');
        requireSessionAccess(context, key, sessionId, 'sessions:view');
        if (!context.identities.dynamicLoginState(sessionId)) throw ApiError.notFound('No login was started in this session.');
        await context.identities.finishDynamicLogin(sessionId, (body?.timeout ?? 60) * 1000);
        return { data: dynamicState(context, sessionId) };
      },
    }),
  ];
}

function dynamicState(context: ApiContext, sessionId: string): Record<string, unknown> {
  const state = context.identities.dynamicLoginState(sessionId);
  if (!state) throw ApiError.notFound('No login was started in this session.');
  return {
    session_id: sessionId,
    identity_id: state.identityId,
    status: state.status,
    ...(state.method ? { method: state.method } : {}),
    ...(state.error ? { error: state.error } : {}),
  };
}
