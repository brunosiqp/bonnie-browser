import { X509Certificate } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { isIP } from 'node:net';
import path from 'node:path';
import tls from 'node:tls';
import { z } from 'zod';
import { defineRoute, type RouteDefinition } from '../api/route.js';
import { ApiError } from '../errors.js';
import { SuccessResponseSchema } from '../schema/responses.js';
import { newId } from '../util/ids.js';
import { type Db, str, strOrNull, type Row } from './db.js';
import { receiveForm } from './multipart.js';

export interface CertificateOptions {
  /** How long a verification verdict for one host is reused. Defaults to 60 s. */
  verdictTtlMs?: number;
  /** Time allowed for the verification handshake. Defaults to 5 s. */
  probeTimeoutMs?: number;
}

export interface CertificateRecord {
  id: string;
  name: string;
  description: string | null;
  pem: string;
  subject: string;
  fingerprint256: string;
  validTo: string;
  createdAt: string;
}

export const CERTIFICATE_NAME_PATTERN = /^[a-zA-Z0-9\-_]{1,255}$/;
const MAX_CERTIFICATE_BYTES = 1024 * 1024;

export function ensureCertificateSchema(db: Db): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS certificates (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL UNIQUE,
      description TEXT,
      pem TEXT NOT NULL,
      subject TEXT NOT NULL,
      fingerprint256 TEXT NOT NULL,
      valid_to TEXT NOT NULL,
      created_at TEXT NOT NULL
    );
  `);
}

/** Parses a PEM bundle or a DER certificate. Throws a 400 for anything else. */
export function parseCertificates(bytes: Buffer): X509Certificate[] {
  const text = bytes.toString('latin1');
  if (/-----BEGIN [A-Z ]*PRIVATE KEY-----/.test(text)) {
    throw ApiError.badRequest('The file contains a private key; upload only the certificate.');
  }
  const blocks = text.match(/-----BEGIN CERTIFICATE-----[\s\S]+?-----END CERTIFICATE-----/g);
  const sources: Array<string | Buffer> = blocks ?? [bytes];
  if (sources.length > 20) throw ApiError.badRequest('The file holds too many certificates.');
  const certificates: X509Certificate[] = [];
  for (const source of sources) {
    try {
      certificates.push(new X509Certificate(source));
    } catch {
      throw ApiError.badRequest('The file is not a valid X.509 certificate (PEM or DER).');
    }
  }
  for (const certificate of certificates) {
    if (Date.parse(certificate.validTo) < Date.now()) throw ApiError.badRequest('The certificate has expired.');
  }
  return certificates;
}

/**
 * Certificate authorities trusted in addition to the browser's own, for sites
 * signed by a private CA.
 *
 * How a session uses them: the browser reports each certificate error before
 * failing the request; the platform then performs its own TLS handshake with
 * that host, trusting only the uploaded certificates, and lets the request
 * through only when that handshake succeeds. Errors on every other site keep
 * failing. Limitations: the verification connects to the host directly, so it
 * does not follow the session's proxy, and it judges the host rather than the
 * exact connection the browser made.
 */
export class CertificateService {
  private readonly verdictTtlMs: number;
  private readonly probeTimeoutMs: number;
  private readonly verdicts = new Map<string, { trusted: boolean; at: number }>();

  constructor(
    private readonly db: Db,
    options: CertificateOptions = {},
  ) {
    this.verdictTtlMs = options.verdictTtlMs ?? 60_000;
    this.probeTimeoutMs = options.probeTimeoutMs ?? 5000;
    ensureCertificateSchema(db);
  }

  private toRecord(row: Row): CertificateRecord {
    return {
      id: str(row.id),
      name: str(row.name),
      description: strOrNull(row.description),
      pem: str(row.pem),
      subject: str(row.subject),
      fingerprint256: str(row.fingerprint256),
      validTo: str(row.valid_to),
      createdAt: str(row.created_at),
    };
  }

  list(): CertificateRecord[] {
    return this.db.all('SELECT * FROM certificates ORDER BY created_at, name').map((row) => this.toRecord(row));
  }

  count(): number {
    return Number(this.db.get('SELECT COUNT(*) AS n FROM certificates')?.n ?? 0);
  }

  create(name: string, bytes: Buffer, description?: string | null): CertificateRecord {
    if (!CERTIFICATE_NAME_PATTERN.test(name)) {
      throw ApiError.badRequest('A certificate name may contain letters, digits, dashes and underscores.');
    }
    if (description && description.length > 1000) throw ApiError.badRequest('The description is too long.');
    if (bytes.length === 0 || bytes.length > MAX_CERTIFICATE_BYTES) throw ApiError.badRequest('The certificate file is empty or too large.');
    const certificates = parseCertificates(bytes);
    if (this.db.get('SELECT id FROM certificates WHERE name = ?', name)) {
      throw ApiError.conflict(`A certificate named "${name}" already exists.`);
    }
    const first = certificates[0] as X509Certificate;
    const id = newId();
    this.db.run(
      'INSERT INTO certificates (id, name, description, pem, subject, fingerprint256, valid_to, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
      id,
      name,
      description || null,
      certificates.map((certificate) => certificate.toString().trim()).join('\n') + '\n',
      first.subject.replace(/\n/g, ', '),
      first.fingerprint256,
      new Date(first.validTo).toISOString(),
      new Date().toISOString(),
    );
    this.verdicts.clear();
    return this.toRecord(this.db.get('SELECT * FROM certificates WHERE id = ?', id) as Row);
  }

  remove(name: string): void {
    if (this.db.run('DELETE FROM certificates WHERE name = ?', name) === 0) throw ApiError.notFound('Certificate not found.');
    this.verdicts.clear();
  }

  /** PEM text of every uploaded certificate. */
  trustAnchors(): string[] {
    return this.list().map((record) => record.pem);
  }

  /**
   * True when the host presents a chain that verifies against the uploaded
   * certificates alone (the system roots are not consulted) and matches the
   * host name.
   */
  async isHostTrusted(host: string, port: number): Promise<boolean> {
    const key = `${host.toLowerCase()}:${port}`;
    const cached = this.verdicts.get(key);
    if (cached && Date.now() - cached.at < this.verdictTtlMs) return cached.trusted;
    const anchors = this.trustAnchors();
    const trusted = anchors.length > 0 && (await this.probe(host, port, anchors));
    this.verdicts.set(key, { trusted, at: Date.now() });
    if (this.verdicts.size > 500) this.verdicts.delete(this.verdicts.keys().next().value as string);
    return trusted;
  }

  private probe(host: string, port: number, anchors: string[]): Promise<boolean> {
    return new Promise((resolve) => {
      const bare = host.replace(/^\[|\]$/g, '');
      let settled = false;
      const finish = (trusted: boolean): void => {
        if (settled) return;
        settled = true;
        socket.destroy();
        resolve(trusted);
      };
      const socket = tls.connect({
        host: bare,
        port,
        ca: anchors,
        rejectUnauthorized: true,
        ...(isIP(bare) ? {} : { servername: bare }),
      });
      socket.setTimeout(this.probeTimeoutMs, () => finish(false));
      socket.once('secureConnect', () => finish(socket.authorized));
      socket.once('error', () => finish(false));
    });
  }
}

const TAG = 'Certificates';

const CertificateSchema = z.object({
  id: z.string(),
  name: z.string(),
  description: z.string().nullable(),
  createdAt: z.string(),
  subject: z.string(),
  fingerprint256: z.string(),
  validTo: z.string(),
});

function publicCertificate(record: CertificateRecord): Record<string, unknown> {
  return {
    id: record.id,
    name: record.name,
    description: record.description,
    createdAt: record.createdAt,
    subject: record.subject,
    fingerprint256: record.fingerprint256,
    validTo: record.validTo,
  };
}

export function certificateRoutes(tmpDir: (root: string) => string = (root) => path.join(root, 'certificates-incoming')): RouteDefinition[] {
  return [
    defineRoute({
      method: 'POST',
      path: '/v1/certificates',
      summary: 'Upload a certificate authority (multipart/form-data: name, file, description)',
      tag: TAG,
      scope: 'certificates:write',
      response: { schema: z.object({ data: CertificateSchema }) },
      handler: async ({ raw, key }, { resources, store }) => {
        const form = await receiveForm(raw, { tmpDir: tmpDir(store.paths.root), maxFileBytes: MAX_CERTIFICATE_BYTES, fileField: 'file' });
        if (!form.file) throw ApiError.badRequest('The form has no file.');
        try {
          const bytes = await readFile(form.file.tmpPath);
          const record = resources.certificates.create((form.fields['name'] ?? '').trim(), bytes, form.fields['description']);
          store.audit({ actor: key?.id, action: 'certificate.create', target: record.name, remoteAddress: raw.ip });
          return { data: publicCertificate(record) };
        } finally {
          await form.discard();
        }
      },
    }),

    defineRoute({
      method: 'GET',
      path: '/v1/certificates',
      summary: 'List certificates',
      tag: TAG,
      scope: 'certificates:read',
      response: { schema: z.object({ data: z.array(CertificateSchema) }) },
      handler: (_request, { resources }) => ({ data: resources.certificates.list().map(publicCertificate) }),
    }),

    defineRoute({
      method: 'DELETE',
      path: '/v1/certificates/:name',
      summary: 'Delete a certificate',
      tag: TAG,
      scope: 'certificates:write',
      response: { schema: SuccessResponseSchema },
      handler: ({ params, key, raw }, { resources, store }) => {
        resources.certificates.remove(params['name'] ?? '');
        store.audit({ actor: key?.id, action: 'certificate.delete', target: params['name'], remoteAddress: raw.ip });
        return { data: { status: 'success' } };
      },
    }),
  ];
}
