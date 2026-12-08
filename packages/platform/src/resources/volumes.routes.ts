import { randomUUID } from 'node:crypto';
import { createReadStream } from 'node:fs';
import path from 'node:path';
import type { Readable } from 'node:stream';
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { defineRoute, type ApiContext, type RouteDefinition } from '../api/route.js';
import { ApiError } from '../errors.js';
import { receiveForm, writeCapped } from './multipart.js';
import { decodeCursor, encodeCursor, queryFlag } from './route-helpers.js';
import { attachmentHeader } from './safe-path.js';
import type { VolumeEntry, VolumeFileInfo, VolumeRecord } from './volumes.js';

const TAG = 'Volumes';
const STATE = z.enum(['creating', 'ready', 'deleting', 'deleted', 'error']);

const VolumeSchema = z.object({
  id: z.string(),
  name: z.string(),
  state: STATE,
  error_reason: z.string().nullable(),
  created_at: z.string(),
  updated_at: z.string(),
  last_used_at: z.string().nullable(),
  deleted_at: z.string().nullable(),
});

const FileEntrySchema = z.object({
  path: z.string(),
  type: z.enum(['file', 'directory']),
  size: z.number().int().nullable(),
  last_modified: z.string().nullable(),
  etag: z.string().nullable(),
});

const FileInfoSchema = z.object({
  path: z.string(),
  size: z.number().int(),
  etag: z.string().nullable(),
  content_type: z.string().nullable(),
  last_modified: z.string().nullable(),
});

const listLimit = z.coerce.number().int().min(1).max(1000).default(1000);

function publicVolume(record: VolumeRecord): Record<string, unknown> {
  return {
    id: record.id,
    name: record.name,
    state: record.state,
    error_reason: record.errorReason,
    created_at: record.createdAt,
    updated_at: record.updatedAt,
    last_used_at: record.lastUsedAt,
    deleted_at: record.deletedAt,
  };
}

function publicEntry(entry: VolumeEntry): Record<string, unknown> {
  return { path: entry.path, type: entry.type, size: entry.size, last_modified: entry.lastModified, etag: entry.etag };
}

function publicInfo(info: VolumeFileInfo): Record<string, unknown> {
  return {
    path: info.path,
    size: info.size,
    etag: info.etag,
    content_type: info.contentType,
    last_modified: info.lastModified,
  };
}

export function volumeRoutes(): RouteDefinition[] {
  return [
    defineRoute({
      method: 'POST',
      path: '/v1/volumes',
      summary: 'Create a volume',
      tag: TAG,
      scope: 'volumes:write',
      body: z.object({ name: z.string().min(1).max(64) }),
      response: { schema: z.object({ data: VolumeSchema }) },
      handler: async ({ body, key, raw }, { resources, store }) => {
        const record = await resources.volumes.create(body.name);
        store.audit({ actor: key?.id, action: 'volume.create', target: record.id, remoteAddress: raw.ip });
        return { data: publicVolume(record) };
      },
    }),

    defineRoute({
      method: 'GET',
      path: '/v1/volumes',
      summary: 'List volumes',
      tag: TAG,
      scope: 'volumes:read',
      query: z.object({ include_deleted: queryFlag, state: STATE.optional() }),
      response: { schema: z.object({ data: z.object({ count: z.number().int(), items: z.array(VolumeSchema) }) }) },
      handler: ({ query }, { resources }) => {
        const items = resources.volumes
          .list({ includeDeleted: query.include_deleted, state: query.state })
          .map(publicVolume);
        return { data: { count: items.length, items } };
      },
    }),

    defineRoute({
      method: 'GET',
      path: '/v1/volumes/by-name/:name',
      summary: 'Get a volume by name',
      tag: TAG,
      scope: 'volumes:read',
      response: { schema: z.object({ data: VolumeSchema }) },
      handler: ({ params }, { resources }) => ({ data: publicVolume(resources.volumes.getByName(params['name'] ?? '')) }),
    }),

    defineRoute({
      method: 'GET',
      path: '/v1/volumes/:volume_id',
      summary: 'Get a volume',
      tag: TAG,
      scope: 'volumes:read',
      response: { schema: z.object({ data: VolumeSchema }) },
      handler: ({ params }, { resources }) => ({ data: publicVolume(resources.volumes.get(params['volume_id'] ?? '')) }),
    }),

    defineRoute({
      method: 'DELETE',
      path: '/v1/volumes/:volume_id',
      summary: 'Delete a volume and its files',
      tag: TAG,
      scope: 'volumes:write',
      response: { schema: z.object({ data: z.object({ id: z.string(), status: z.enum(['deleting', 'deleted']) }) }) },
      handler: async ({ params, key, raw }, { resources, store }) => {
        const id = params['volume_id'] ?? '';
        await resources.volumes.remove(id);
        store.audit({ actor: key?.id, action: 'volume.delete', target: id, remoteAddress: raw.ip });
        return { data: { id, status: 'deleted' } };
      },
    }),

    defineRoute({
      method: 'GET',
      path: '/v1/volumes/:volume_id/files',
      summary: 'List the files of a volume folder',
      tag: TAG,
      scope: 'volumes:read',
      query: z.object({
        path: z.string().optional(),
        recursive: queryFlag,
        cursor: z.string().optional(),
        limit: listLimit,
      }),
      response: {
        schema: z.object({ data: z.object({ items: z.array(FileEntrySchema), next_cursor: z.string().nullable() }) }),
      },
      handler: async ({ params, query }, { resources }) => {
        const page = await resources.volumes.listFiles(params['volume_id'] ?? '', {
          path: query.path,
          recursive: query.recursive,
          cursor: decodeCursor(query.cursor),
          limit: query.limit,
        });
        return { data: { items: page.items.map(publicEntry), next_cursor: page.next ? encodeCursor(page.next) : null } };
      },
    }),

    defineRoute({
      method: 'POST',
      path: '/v1/volumes/:volume_id/files',
      summary: 'Upload a file to a volume (multipart/form-data: file, path, overwrite)',
      tag: TAG,
      scope: 'volumes:write',
      response: { schema: z.object({ data: FileInfoSchema }) },
      handler: async ({ params, raw, key }, { resources, store }) => {
        const { volumes } = resources;
        const id = params['volume_id'] ?? '';
        volumes.get(id);
        const form = await receiveForm(raw, { tmpDir: volumes.tmpDir, maxFileBytes: volumes.maxUploadBytes, fileField: 'file' });
        if (!form.file) throw ApiError.badRequest('The form has no file.');
        const target = form.fields['path'] || form.file.filename;
        const info = await volumes.commitFile(id, target, form.file.tmpPath, form.fields['overwrite'] === 'true');
        store.audit({ actor: key?.id, action: 'volume.file.upload', target: id, remoteAddress: raw.ip, detail: { path: info.path } });
        return { data: publicInfo(info) };
      },
    }),

    defineRoute({
      method: 'DELETE',
      path: '/v1/volumes/:volume_id/files',
      summary: 'Delete a file, or everything below a folder',
      tag: TAG,
      scope: 'volumes:write',
      query: z.object({ path: z.string().optional(), prefix: z.string().optional(), recursive: queryFlag }),
      response: { schema: z.object({ data: z.object({ status: z.literal('success'), deleted_count: z.number().int() }) }) },
      handler: async ({ params, query, key, raw }, { resources, store }) => {
        const id = params['volume_id'] ?? '';
        const count = await resources.volumes.deleteFiles(id, query);
        store.audit({ actor: key?.id, action: 'volume.file.delete', target: id, remoteAddress: raw.ip });
        return { data: { status: 'success', deleted_count: count } };
      },
    }),

    defineRoute({
      method: 'POST',
      path: '/v1/volumes/:volume_id/files/upload-url',
      summary: 'Get a single-use, short-lived URL to upload one file with PUT',
      tag: TAG,
      scope: 'volumes:write',
      body: z.object({
        path: z.string().min(1),
        content_type: z.string().max(200).optional(),
        size: z.number().int().min(0).optional(),
      }),
      response: {
        schema: z.object({
          data: z.object({
            signed_url: z.string(),
            method: z.literal('PUT'),
            headers: z.record(z.string(), z.string()),
            expires_in: z.number().int(),
          }),
        }),
      },
      handler: async ({ params, body, baseUrl }, { resources }) => {
        const { volumes, signer } = resources;
        const id = params['volume_id'] ?? '';
        if (body.size !== undefined && body.size > volumes.maxSignedUploadBytes) {
          throw new ApiError(413, `The file is larger than the limit of ${volumes.maxSignedUploadBytes} bytes.`);
        }
        const clean = await volumes.prepareWrite(id, body.path, true, body.size);
        const token = signer.sign({ use: 'volume-upload', volume: id, path: clean, size: body.size ?? null }, volumes.signedUrlTtlSeconds);
        return {
          data: {
            signed_url: `${baseUrl}/v1/volumes/${id}/files/signed-upload?token=${encodeURIComponent(token)}`,
            method: 'PUT',
            headers: { 'Content-Type': body.content_type ?? 'application/octet-stream' },
            expires_in: volumes.signedUrlTtlSeconds,
          },
        };
      },
    }),

    defineRoute({
      method: 'GET',
      path: '/v1/volumes/:volume_id/files/stat',
      summary: 'Metadata of one file',
      tag: TAG,
      scope: 'volumes:read',
      query: z.object({ path: z.string().min(1) }),
      response: { schema: z.object({ data: FileInfoSchema }) },
      handler: async ({ params, query }, { resources }) => ({
        data: publicInfo(await resources.volumes.stat(params['volume_id'] ?? '', query.path)),
      }),
    }),

    defineRoute({
      method: 'GET',
      path: '/v1/volumes/:volume_id/files/download',
      summary: 'Get a short-lived download URL for a file (or a redirect to it)',
      tag: TAG,
      scope: 'volumes:read',
      query: z.object({ path: z.string().min(1), redirect: queryFlag }),
      response: {
        schema: z.object({
          data: z.object({
            signed_url: z.string(),
            expires_in: z.number().int(),
            size: z.number().int(),
            content_type: z.string().nullable(),
          }),
        }),
      },
      handler: async ({ params, query, baseUrl, reply }, { resources }) => {
        const { volumes, signer } = resources;
        const id = params['volume_id'] ?? '';
        const info = await volumes.stat(id, query.path);
        const token = signer.sign({ use: 'volume-download', volume: id, path: info.path }, volumes.signedUrlTtlSeconds);
        const url = `${baseUrl}/v1/volumes/${id}/files/signed-download?token=${encodeURIComponent(token)}`;
        if (query.redirect) return reply.redirect(url, 302);
        return {
          data: { signed_url: url, expires_in: volumes.signedUrlTtlSeconds, size: info.size, content_type: info.contentType },
        };
      },
    }),

    defineRoute({
      method: 'GET',
      path: '/v1/volumes/:volume_id/files/signed-download',
      summary: 'Download a file with a signed URL',
      tag: TAG,
      auth: 'custom',
      hidden: true,
      handler: async ({ params, raw, reply }, { resources }) => {
        const token = new URL(raw.url, 'http://localhost').searchParams.get('token');
        const claims = resources.signer.verify(token);
        const id = params['volume_id'] ?? '';
        if (!claims || claims['use'] !== 'volume-download' || claims['volume'] !== id) {
          throw ApiError.forbidden('The download URL is invalid or has expired.');
        }
        const info = await resources.volumes.stat(id, String(claims['path']));
        return reply
          .type(info.contentType ?? 'application/octet-stream')
          .header('Content-Length', info.size)
          .header('Content-Disposition', attachmentHeader(path.posix.basename(info.path)))
          .send(createReadStream(info.full));
      },
    }),

    defineRoute({
      method: 'GET',
      path: '/v1/volumes/:volume_id/paths',
      summary: 'List every path of a volume below a prefix',
      tag: TAG,
      scope: 'volumes:read',
      query: z.object({ prefix: z.string().optional(), cursor: z.string().optional(), limit: listLimit }),
      response: { schema: z.object({ data: z.object({ items: z.array(z.string()), next_cursor: z.string().nullable() }) }) },
      handler: async ({ params, query }, { resources }) => {
        const page = await resources.volumes.listPaths(params['volume_id'] ?? '', {
          prefix: query.prefix,
          cursor: decodeCursor(query.cursor),
          limit: query.limit,
        });
        return { data: { items: page.items, next_cursor: page.next ? encodeCursor(page.next) : null } };
      },
    }),

    defineRoute({
      method: 'POST',
      path: '/v1/volumes/:volume_id/directories',
      summary: 'Create a folder',
      tag: TAG,
      scope: 'volumes:write',
      body: z.object({ path: z.string().min(1) }),
      response: { schema: z.object({ data: z.object({ path: z.string(), type: z.literal('directory') }) }) },
      handler: async ({ params, body }, { resources }) => ({
        data: { path: await resources.volumes.createDirectory(params['volume_id'] ?? '', body.path), type: 'directory' },
      }),
    }),
  ];
}

/**
 * The signed upload endpoint takes the raw file as the request body, whatever
 * its content type, so it lives in its own scope with a pass-through parser.
 */
export function registerSignedUpload(app: FastifyInstance, context: ApiContext): void {
  void app.register(async (scope) => {
    scope.removeAllContentTypeParsers();
    scope.addContentTypeParser('*', (_request, payload, done) => done(null, payload));
    scope.route({
      method: 'PUT',
      url: '/v1/volumes/:volume_id/files/signed-upload',
      config: { definition: { auth: 'custom' } },
      handler: async (request, reply) => {
        const { volumes, signer } = context.resources;
        const id = (request.params as Record<string, string>)['volume_id'] ?? '';
        const token = new URL(request.url, 'http://localhost').searchParams.get('token');
        // Consumed before the first byte is read: the URL works exactly once.
        const claims = signer.verify(token, { consume: true });
        if (!claims || claims['use'] !== 'volume-upload' || claims['volume'] !== id) {
          throw ApiError.forbidden('The upload URL is invalid, expired or already used.');
        }
        const declared = typeof claims['size'] === 'number' ? claims['size'] : null;
        const limit = declared ?? volumes.maxSignedUploadBytes;
        const body = request.body as Readable | undefined;
        if (!body || typeof body.pipe !== 'function') throw ApiError.badRequest('The request has no body.');
        const tmpPath = path.join(volumes.tmpDir, randomUUID());
        await writeCapped(body, tmpPath, limit);
        const info = await volumes.commitFile(id, String(claims['path']), tmpPath, true);
        context.store.audit({ action: 'volume.file.upload', target: id, remoteAddress: request.ip, detail: { path: info.path, signed: true } });
        return reply.send({ data: publicInfo(info) });
      },
    });
  });
}
