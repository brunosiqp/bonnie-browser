/** API key scopes introduced by the resource modules. */
export const RESOURCE_SCOPES = [
  'webhooks:read',
  'webhooks:write',
  'events:write',
  'batches:read',
  'batches:write',
  'volumes:read',
  'volumes:write',
  'extensions:read',
  'extensions:write',
  'certificates:read',
  'certificates:write',
  'integrations:read',
  'integrations:write',
  'billing:read',
  'agent_access:read',
  'agent_access:write',
] as const;
