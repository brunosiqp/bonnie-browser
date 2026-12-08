import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import { loadSections, rankSections, type DocSection } from './docs-search.js';
import { MCP_VERSION, describeError, guarded, json, resolveClient, text, type ServerOptions } from './shared.js';

const HTTP_METHODS = ['get', 'post', 'put', 'patch', 'delete', 'head', 'options'] as const;
const OPENAPI_SOURCE = 'openapi';

type JsonObject = Record<string, unknown>;

export interface ApiOperation {
  method: string;
  path: string;
  summary: string;
  description: string;
  tags: string[];
  operation: JsonObject;
}

function isObject(value: unknown): value is JsonObject {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function str(value: unknown): string {
  return typeof value === 'string' ? value : '';
}

/** Flattens the `paths` of an OpenAPI document into one entry per operation. */
export function listOperations(document: unknown): ApiOperation[] {
  const paths = isObject(document) && isObject(document['paths']) ? document['paths'] : {};
  const out: ApiOperation[] = [];
  for (const [route, item] of Object.entries(paths)) {
    if (!isObject(item)) continue;
    for (const method of HTTP_METHODS) {
      const operation = item[method];
      if (!isObject(operation)) continue;
      out.push({
        method: method.toUpperCase(),
        path: route,
        summary: str(operation['summary']),
        description: str(operation['description']),
        tags: Array.isArray(operation['tags']) ? operation['tags'].filter((tag): tag is string => typeof tag === 'string') : [],
        operation,
      });
    }
  }
  return out;
}

/** Collects the `#/components/schemas/*` definitions an operation refers to, following nested references. */
export function referencedSchemas(document: unknown, operation: JsonObject): JsonObject {
  const components = isObject(document) && isObject(document['components']) ? document['components'] : {};
  const schemas = isObject(components['schemas']) ? components['schemas'] : {};
  const found: JsonObject = {};
  const visit = (value: unknown): void => {
    if (Array.isArray(value)) return value.forEach(visit);
    if (!isObject(value)) return;
    const ref = value['$ref'];
    if (typeof ref === 'string' && ref.startsWith('#/components/schemas/')) {
      const name = ref.slice('#/components/schemas/'.length);
      if (!(name in found) && name in schemas) {
        found[name] = schemas[name];
        visit(schemas[name]);
      }
    }
    Object.values(value).forEach(visit);
  };
  visit(operation);
  return found;
}

function operationSection(entry: ApiOperation): DocSection {
  const parameters = Array.isArray(entry.operation['parameters'])
    ? entry.operation['parameters'].map((parameter) => (isObject(parameter) ? str(parameter['name']) : '')).filter(Boolean)
    : [];
  const lines = [
    entry.summary,
    entry.description,
    entry.tags.length ? `Tags: ${entry.tags.join(', ')}` : '',
    parameters.length ? `Parameters: ${parameters.join(', ')}` : '',
  ];
  return {
    file: OPENAPI_SOURCE,
    heading: `${entry.method} ${entry.path}`,
    line: 0,
    text: lines.filter(Boolean).join('\n') || `${entry.method} ${entry.path}`,
  };
}

function resolveDocsPaths(options: ServerOptions): string[] {
  if (options.docsPaths?.length) return options.docsPaths;
  const fromEnv = process.env['BONNIE_DOCS_PATH'];
  return fromEnv ? fromEnv.split(path.delimiter).filter(Boolean) : [];
}

/**
 * Server that answers questions about the local documentation and the
 * OpenAPI description of the platform.
 */
export function createDocsServer(options: ServerOptions = {}): McpServer {
  const docsPaths = resolveDocsPaths(options);
  let cachedDocument: Promise<unknown> | undefined;

  const loadOpenApi = (): Promise<unknown> => {
    cachedDocument ??= (async () => {
      if (options.openapiPath) {
        try {
          return JSON.parse(await readFile(options.openapiPath, 'utf8')) as unknown;
        } catch (error) {
          throw new Error(`Could not read the OpenAPI document at ${options.openapiPath}: ${describeError(error)}`);
        }
      }
      try {
        return await resolveClient(options).openapi();
      } catch (error) {
        throw new Error(`Could not load the OpenAPI document from the platform. ${describeError(error)}`);
      }
    })();
    // A failed load is not kept, so the next call tries again.
    cachedDocument.catch(() => {
      cachedDocument = undefined;
    });
    return cachedDocument;
  };

  const server = new McpServer(
    { name: 'bonnie-docs', version: MCP_VERSION },
    {
      instructions:
        'Answers questions about the Bonnie platform from its local documentation and OpenAPI description. Use ' +
        'search_docs to find a topic, read_doc for the full text of a section, list_endpoints to browse the REST API and ' +
        'get_endpoint for the parameters and schemas of one endpoint.',
    },
  );

  server.registerTool(
    'search_docs',
    {
      title: 'Search the documentation',
      description:
        'Searches the local documentation files and the endpoints of the OpenAPI description. Returns the best matching ' +
        'sections with source, heading and an excerpt.',
      inputSchema: {
        query: z.string().min(1).describe('Words to look for.'),
        limit: z.number().int().min(1).max(20).optional().describe('How many sections to return. Defaults to 5.'),
      },
      annotations: { readOnlyHint: true },
    },
    guarded(async (args) => {
      const sections = await loadSections(docsPaths);
      let apiNote = '';
      try {
        sections.push(...listOperations(await loadOpenApi()).map(operationSection));
      } catch (error) {
        if (docsPaths.length === 0) {
          throw new Error(
            `Nothing to search. ${describeError(error)} Start the server with --docs <file or directory> to search local files.`,
          );
        }
        apiNote = `\n\n(API endpoints were not searched: ${describeError(error)})`;
      }
      const hits = rankSections(sections, args.query, args.limit ?? 5);
      if (hits.length === 0) return text(`No documentation section matches "${args.query}".${apiNote}`);
      return text(
        hits
          .map((hit) => {
            const source = hit.file === OPENAPI_SOURCE ? 'API endpoint' : `${hit.file}:${hit.line}`;
            return `## ${hit.heading}\n${source}\n\n${hit.excerpt}`;
          })
          .join('\n\n---\n\n') + apiNote,
      );
    }),
  );

  server.registerTool(
    'read_doc',
    {
      title: 'Read a documentation section',
      description:
        'Returns the full text of one documentation file found by search_docs, or of one section when heading is given.',
      inputSchema: {
        file: z.string().min(1).describe('File path exactly as reported by search_docs.'),
        heading: z.string().optional().describe('Heading of the section to return. Omit for the whole file.'),
      },
      annotations: { readOnlyHint: true },
    },
    guarded(async (args) => {
      if (docsPaths.length === 0) {
        throw new Error('No documentation files are configured. Start the server with --docs <file or directory>.');
      }
      const wanted = path.resolve(args.file);
      const sections = (await loadSections(docsPaths)).filter((section) => path.resolve(section.file) === wanted);
      if (sections.length === 0) throw new Error(`${args.file} is not one of the configured documentation files.`);
      const heading = args.heading?.trim().toLowerCase();
      const selected = heading ? sections.filter((section) => section.heading.toLowerCase() === heading) : sections;
      if (selected.length === 0) {
        const known = [...new Set(sections.map((section) => section.heading))].join('; ');
        throw new Error(`No section "${args.heading}" in ${args.file}. Sections: ${known}`);
      }
      return text(selected.map((section) => section.text).join('\n\n'));
    }),
  );

  server.registerTool(
    'list_endpoints',
    {
      title: 'List API endpoints',
      description: 'Lists the endpoints of the REST API with their summaries, optionally filtered by tag or by words.',
      inputSchema: {
        tag: z.string().optional().describe('Only endpoints with this tag, for example Sessions.'),
        search: z.string().optional().describe('Only endpoints whose path or summary contains this text.'),
      },
      annotations: { readOnlyHint: true },
    },
    guarded(async (args) => {
      const tag = args.tag?.trim().toLowerCase();
      const search = args.search?.trim().toLowerCase();
      const operations = listOperations(await loadOpenApi()).filter(
        (entry) =>
          (!tag || entry.tags.some((name) => name.toLowerCase() === tag)) &&
          (!search || `${entry.method} ${entry.path} ${entry.summary}`.toLowerCase().includes(search)),
      );
      if (operations.length === 0) return text('No endpoint matches.');
      return text(
        operations.map((entry) => `${entry.method} ${entry.path}${entry.summary ? ` - ${entry.summary}` : ''}`).join('\n'),
      );
    }),
  );

  server.registerTool(
    'get_endpoint',
    {
      title: 'Describe an API endpoint',
      description:
        'Returns the OpenAPI description of one endpoint: parameters, request body, responses and the schemas they refer to.',
      inputSchema: {
        method: z.string().min(1).describe('HTTP method, for example POST.'),
        path: z.string().min(1).describe('Path as listed by list_endpoints, for example /v1/sessions.'),
      },
      annotations: { readOnlyHint: true },
    },
    guarded(async (args) => {
      const document = await loadOpenApi();
      const method = args.method.trim().toUpperCase();
      const route = args.path.trim();
      const operations = listOperations(document);
      // Path parameters are written `{id}` in OpenAPI and often `:id` elsewhere.
      const normalise = (value: string): string => value.replace(/:([A-Za-z0-9_]+)/g, '{$1}').replace(/\/+$/, '');
      const found = operations.find((entry) => entry.method === method && normalise(entry.path) === normalise(route));
      if (!found) {
        const samePath = operations.filter((entry) => normalise(entry.path) === normalise(route)).map((entry) => entry.method);
        throw new Error(
          samePath.length
            ? `${route} does not accept ${method}. It accepts: ${samePath.join(', ')}.`
            : `No endpoint ${method} ${route}. Use list_endpoints to see the available paths.`,
        );
      }
      return json({
        method: found.method,
        path: found.path,
        ...found.operation,
        schemas: referencedSchemas(document, found.operation),
      });
    }),
  );

  return server;
}
