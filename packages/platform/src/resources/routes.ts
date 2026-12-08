import multipart from '@fastify/multipart';
import type { FastifyInstance } from 'fastify';
import type { ApiContext, RouteDefinition } from '../api/route.js';
import { agentAccessRoutes } from './agent-access.js';
import { batchRoutes } from './batches.routes.js';
import { billingRoutes } from './billing.js';
import { certificateRoutes } from './certificates.js';
import { extensionRoutes } from './extensions.js';
import { integrationRoutes } from './integrations.js';
import { sessionFileRoutes } from './session-files.js';
import { registerSignedUpload, volumeRoutes } from './volumes.routes.js';
import { webBotAuthRoutes } from './web-bot-auth.js';
import { coordinationRoutes, webhookRoutes } from './webhooks.routes.js';

export function resourceRoutes(): RouteDefinition[] {
  return [
    ...webhookRoutes(),
    ...coordinationRoutes(),
    ...batchRoutes(),
    ...volumeRoutes(),
    ...sessionFileRoutes(),
    ...extensionRoutes(),
    ...certificateRoutes(),
    ...integrationRoutes(),
    ...billingRoutes(),
    ...agentAccessRoutes(),
    ...webBotAuthRoutes(),
  ];
}

/** Body handling the resource routes need beyond JSON: multipart forms and raw uploads. */
export function registerResourcePlugins(app: FastifyInstance, context: ApiContext): void {
  void app.register(multipart);
  registerSignedUpload(app, context);
}
