import { createHmac, randomUUID, timingSafeEqual } from 'node:crypto';
import { closeSync, mkdirSync, openSync, readFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { dirname, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import packageMetadata from '../package.json' with { type: 'json' };

const MAX_BODY_BYTES = 32 * 1024;
const MAX_RATE_BUCKETS = 10_000;
const MAX_PENDING_NOTIFICATIONS = 16;
const BEARER_VALUE = /^[A-Za-z0-9._~+/-]+=*$/;
const ADMIN_PLACEHOLDER = 'replace-with-a-long-random-value';
const VALID_STATUSES = new Set(['new', 'read', 'replied', 'spam', 'archived']);
const SUBMISSION_FIELDS = new Set(['name', 'email', 'subject', 'message', 'website']);
const FORM_KEY_PATTERN = /^[a-z0-9_-]{2,64}$/;
const EMAIL_PATTERN = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

const json = (response, status, payload, headers = {}) => {
  const body = JSON.stringify(payload);
  response.writeHead(status, {
    'cache-control': 'no-store',
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(body),
    ...headers,
  });
  response.end(body);
};

const text = (response, status, body, headers = {}) => {
  response.writeHead(status, {
    'cache-control': 'public, max-age=300',
    'content-type': 'text/javascript; charset=utf-8',
    'content-length': Buffer.byteLength(body),
    ...headers,
  });
  response.end(body);
};

const safeEqual = (provided, expected) => {
  if (!provided || !expected) return false;
  const left = Buffer.from(provided);
  const right = Buffer.from(expected);
  return left.length === right.length && timingSafeEqual(left, right);
};

const httpError = (status, code, message) => Object.assign(new Error(message), { status, code });
const bodyTooLarge = () => httpError(413, 'body_too_large', 'Request body is too large.');

const readJson = async (request) => {
  if (Number(request.headers['content-length']) > MAX_BODY_BYTES) throw bodyTooLarge();
  let size = 0;
  const chunks = [];
  for await (const chunk of request.iterator({ destroyOnReturn: false })) {
    size += chunk.length;
    if (size > MAX_BODY_BYTES) throw bodyTooLarge();
    chunks.push(chunk);
  }
  try {
    const decoded = new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks, size));
    return JSON.parse(decoded || '{}');
  } catch {
    throw httpError(400, 'invalid_json', 'Request body must be valid UTF-8 JSON.');
  }
};

const parseInteger = (value, fallback, minimum, maximum) => {
  const parsed = Number.parseInt(String(value ?? ''), 10);
  return Number.isInteger(parsed) ? Math.min(maximum, Math.max(minimum, parsed)) : fallback;
};

const normalizeSubmission = (raw) => {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return { ok: false, code: 'invalid_submission', message: 'Submission must be an object.' };
  }
  const unknown = Object.keys(raw).filter((key) => !SUBMISSION_FIELDS.has(key));
  if (unknown.length) {
    return { ok: false, code: 'unknown_fields', message: 'Submission contains unsupported fields.', details: { fields: unknown } };
  }
  for (const [field, value] of Object.entries(raw)) {
    if (value != null && typeof value !== 'string') {
      return { ok: false, code: 'invalid_field_type', message: 'Submission fields must be strings.', details: { field } };
    }
  }
  const value = {
    name: (raw.name ?? '').trim(),
    email: (raw.email ?? '').trim().toLowerCase(),
    subject: (raw.subject ?? '').trim(),
    message: (raw.message ?? '').trim(),
    website: (raw.website ?? '').trim(),
  };
  if (value.name.length < 2 || value.name.length > 160) return { ok: false, code: 'invalid_name', message: 'Name must contain 2 to 160 characters.' };
  if (value.email.length > 254 || !EMAIL_PATTERN.test(value.email)) return { ok: false, code: 'invalid_email', message: 'A valid email address is required.' };
  if (value.subject.length > 200) return { ok: false, code: 'invalid_subject', message: 'Subject must contain at most 200 characters.' };
  if (value.message.length < 10 || value.message.length > 10_000) return { ok: false, code: 'invalid_message', message: 'Message must contain 10 to 10,000 characters.' };
  if (value.website.length > 500) return { ok: false, code: 'invalid_website', message: 'Website field is invalid.' };
  return { ok: true, value };
};

const publicSubmission = (row) => ({
  id: row.id,
  form_key: row.form_key,
  name: row.name,
  email: row.email,
  subject: row.subject,
  message: row.message,
  status: row.status,
  created_at: row.created_at,
  updated_at: row.updated_at,
});

const adminSecurity = [{ bearerAuth: [] }];
const submissionId = { name: 'id', in: 'path', required: true, schema: { type: 'string', format: 'uuid' } };
const openApiDocument = (port) => ({
  openapi: '3.1.0',
  info: { title: 'Kujo Contact Form Plugin API', version: packageMetadata.version },
  servers: [{ url: '/' }, { url: `http://127.0.0.1:${port}` }],
  paths: {
    '/v1/forms/{formKey}/submissions': {
      parameters: [{ name: 'formKey', in: 'path', required: true, schema: { type: 'string', pattern: FORM_KEY_PATTERN.source } }],
      post: {
        operationId: 'submitContactForm', summary: 'Submit a contact form', security: [],
        responses: { 202: { description: 'Submission accepted' } },
      },
    },
    '/v1/submissions': {
      get: {
        operationId: 'listContactSubmissions', summary: 'List submissions', security: adminSecurity,
        responses: { 200: { description: 'Submission page' } },
      },
    },
    '/v1/submissions/{id}': {
      parameters: [submissionId],
      get: {
        operationId: 'getContactSubmission', summary: 'Read a submission', security: adminSecurity,
        responses: { 200: { description: 'Submission details' } },
      },
      patch: {
        operationId: 'moderateContactSubmission', summary: 'Moderate a submission', security: adminSecurity,
        responses: { 200: { description: 'Updated submission' } },
      },
    },
  },
  components: { securitySchemes: { bearerAuth: { type: 'http', scheme: 'bearer' } } },
});

export function createContactFormApp(options = {}) {
  const config = {
    host: options.host ?? process.env.CONTACT_FORM_HOST ?? '127.0.0.1',
    port: parseInteger(options.port ?? process.env.CONTACT_FORM_PORT, 4312, 0, 65_535),
    dbPath: resolve(options.dbPath ?? process.env.CONTACT_FORM_DB_PATH ?? '.data/contact-form.sqlite'),
    adminBearer: options.adminBearer ?? process.env.CONTACT_FORM_ADMIN_BEARER ?? '',
    allowedOrigins: options.allowedOrigins ?? String(process.env.CONTACT_FORM_ALLOWED_ORIGINS ?? '').split(',').map((value) => value.trim()).filter(Boolean),
    rateLimit: parseInteger(options.rateLimit ?? process.env.CONTACT_FORM_RATE_LIMIT, 5, 1, 1_000),
    rateWindowMs: parseInteger(options.rateWindowMs ?? Number(process.env.CONTACT_FORM_RATE_WINDOW_SECONDS) * 1000, 60_000, 1_000, 86_400_000),
    ipHashKey: options.ipHashKey ?? process.env.CONTACT_FORM_IP_HASH_KEY ?? randomUUID(),
    notifyUrl: options.notifyUrl ?? process.env.CONTACT_FORM_NOTIFY_URL ?? '',
    notifySigningKey: options.notifySigningKey ?? process.env.CONTACT_FORM_NOTIFY_SIGNING_KEY ?? '',
    fetchImpl: options.fetchImpl ?? globalThis.fetch,
    browserSource: options.browserSource ?? fileURLToPath(new URL('./contact-form.js', import.meta.url)),
  };

  if (config.adminBearer && (config.adminBearer.length < 32 || !BEARER_VALUE.test(config.adminBearer) || config.adminBearer === ADMIN_PLACEHOLDER)) {
    throw new Error('CONTACT_FORM_ADMIN_BEARER must be a non-placeholder bearer value with at least 32 characters.');
  }
  if (config.notifyUrl) {
    const endpoint = URL.parse(config.notifyUrl);
    if (!endpoint || endpoint.protocol !== 'https:' || endpoint.username || endpoint.password || endpoint.hash) {
      throw new Error('CONTACT_FORM_NOTIFY_URL must use HTTPS without URL credentials or a fragment.');
    }
  }

  const browserScript = readFileSync(config.browserSource);
  mkdirSync(dirname(config.dbPath), { recursive: true, mode: 0o700 });
  try {
    closeSync(openSync(config.dbPath, 'ax', 0o600));
  } catch (error) {
    if (error.code !== 'EEXIST') throw error;
  }
  const database = new DatabaseSync(config.dbPath);
  let queries;
  try {
    database.exec(`
    PRAGMA journal_mode = WAL;
    PRAGMA foreign_keys = ON;
    CREATE TABLE IF NOT EXISTS submissions (
      id TEXT PRIMARY KEY,
      form_key TEXT NOT NULL,
      name TEXT NOT NULL,
      email TEXT NOT NULL,
      subject TEXT NOT NULL,
      message TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'new',
      ip_hash TEXT NOT NULL,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_submissions_status_created ON submissions(status, created_at DESC);
    CREATE INDEX IF NOT EXISTS idx_submissions_form_created ON submissions(form_key, created_at DESC);
    CREATE INDEX IF NOT EXISTS idx_submissions_created_id ON submissions(created_at DESC, id DESC);
    `);
    queries = {
      insert: database.prepare('INSERT INTO submissions (id, form_key, name, email, subject, message, status, ip_hash, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)'),
      listByStatus: database.prepare('SELECT * FROM submissions WHERE status = ? ORDER BY created_at DESC, id DESC LIMIT ? OFFSET ?'),
      list: database.prepare('SELECT * FROM submissions ORDER BY created_at DESC, id DESC LIMIT ? OFFSET ?'),
      countByStatus: database.prepare('SELECT COUNT(*) AS total FROM submissions WHERE status = ?'),
      count: database.prepare('SELECT COUNT(*) AS total FROM submissions'),
      get: database.prepare('SELECT * FROM submissions WHERE id = ?'),
      update: database.prepare('UPDATE submissions SET status = ?, updated_at = ? WHERE id = ? RETURNING *'),
    };
  } catch (error) {
    database.close();
    throw error;
  }

  const rateBuckets = new Map();
  const notificationShutdown = new AbortController();
  let pendingNotifications = 0;

  const corsHeaders = (origin) => config.allowedOrigins.includes(origin) && origin
    ? { vary: 'origin', 'access-control-allow-origin': origin }
    : { vary: 'origin' };

  const originAllowed = (origin) => !origin || config.allowedOrigins.length === 0 || config.allowedOrigins.includes(origin);

  const ipHash = (request) => createHmac('sha256', config.ipHashKey)
    .update(request.socket.remoteAddress ?? 'unknown')
    .digest('hex');

  const rateRetryAfter = (key) => {
    const now = performance.now();
    for (const [bucketKey, bucket] of rateBuckets) {
      if (bucket.resetAt > now) break;
      rateBuckets.delete(bucketKey);
    }
    const current = rateBuckets.get(key);
    if (current) {
      if (current.count >= config.rateLimit) return Math.ceil((current.resetAt - now) / 1000);
      current.count += 1;
      return 0;
    }
    if (rateBuckets.size >= MAX_RATE_BUCKETS) {
      const earliest = rateBuckets.values().next().value;
      return Math.ceil((earliest.resetAt - now) / 1000);
    }
    rateBuckets.set(key, { count: 1, resetAt: now + config.rateWindowMs });
    return 0;
  };

  const adminAllowed = (request) => {
    const match = /^Bearer +([A-Za-z0-9._~+/-]+=*)$/i.exec(request.headers.authorization ?? '');
    return match !== null && safeEqual(match[1], config.adminBearer);
  };

  const notify = async (submission) => {
    if (!config.notifyUrl || pendingNotifications >= MAX_PENDING_NOTIFICATIONS) return;
    const body = JSON.stringify({ event: 'contact.submitted', data: submission });
    const headers = { 'content-type': 'application/json', 'user-agent': 'kujo-contact-form/1.0' };
    if (config.notifySigningKey) {
      headers['x-kujo-signature'] = `sha256=${createHmac('sha256', config.notifySigningKey).update(body).digest('hex')}`;
    }
    pendingNotifications += 1;
    try {
      const response = await config.fetchImpl(config.notifyUrl, {
        method: 'POST', headers, body, redirect: 'error',
        signal: AbortSignal.any([notificationShutdown.signal, AbortSignal.timeout(5_000)]),
      });
      await response.body?.cancel();
    } finally {
      pendingNotifications -= 1;
    }
  };

  const handleRequest = async (request, response, origin, cors) => {
    const target = request.url ?? '/';
    if (!target.startsWith('/') || target.startsWith('//')) {
      throw httpError(400, 'invalid_target', 'Request target must be an origin-form path.');
    }
    const url = new URL(`http://localhost${target}`);

    if (request.method === 'OPTIONS') {
      if (!originAllowed(origin)) return json(response, 403, { error: { code: 'origin_denied', message: 'Origin is not allowed.' } });
      response.writeHead(204, { ...cors, 'access-control-allow-headers': 'content-type', 'access-control-allow-methods': 'POST, OPTIONS' });
      return response.end();
    }

    if (request.method === 'GET' && url.pathname === '/health') return json(response, 200, { ok: true, service: 'kujo-contact-form', version: packageMetadata.version });
    if (request.method === 'GET' && url.pathname === '/openapi.json') return json(response, 200, openApiDocument(server.address()?.port ?? config.port));
    if (request.method === 'GET' && url.pathname === '/assets/contact-form.js') {
      return text(response, 200, browserScript, { ...cors, 'x-content-type-options': 'nosniff' });
    }

    const publicMatch = url.pathname.match(/^\/v1\/forms\/([a-z0-9_-]+)\/submissions$/);
    if (request.method === 'POST' && publicMatch) {
      if (!originAllowed(origin)) return json(response, 403, { error: { code: 'origin_denied', message: 'Origin is not allowed.' } });
      const formKey = publicMatch[1];
      if (!FORM_KEY_PATTERN.test(formKey)) return json(response, 400, { error: { code: 'invalid_form_key', message: 'Form key is invalid.' } }, cors);
      const requestIpHash = ipHash(request);
      const retryAfter = rateRetryAfter(requestIpHash);
      if (retryAfter) {
        return json(response, 429, { error: { code: 'rate_limited', message: 'Please wait before trying again.' } }, { ...cors, 'retry-after': String(retryAfter) });
      }
      const normalized = normalizeSubmission(await readJson(request));
      if (!normalized.ok) return json(response, 400, { error: { code: normalized.code, message: normalized.message, details: normalized.details ?? {} } }, cors);
      if (normalized.value.website) return json(response, 202, { accepted: true }, cors);

      const now = new Date().toISOString();
      const submission = { id: randomUUID(), form_key: formKey, ...normalized.value, status: 'new', created_at: now, updated_at: now };
      queries.insert.run(submission.id, formKey, submission.name, submission.email, submission.subject, submission.message, submission.status, requestIpHash, now, now);
      void notify(publicSubmission(submission)).catch(() => {});
      return json(response, 202, { accepted: true, submission_id: submission.id }, cors);
    }

    if (url.pathname.startsWith('/v1/submissions')) {
      if (!adminAllowed(request)) return json(response, 401, { error: { code: 'unauthorized', message: 'A valid administration bearer is required.' } }, { 'www-authenticate': 'Bearer' });

      if (request.method === 'GET' && url.pathname === '/v1/submissions') {
        const limit = parseInteger(url.searchParams.get('limit'), 25, 1, 100);
        const offset = parseInteger(url.searchParams.get('offset'), 0, 0, 1_000_000);
        const status = url.searchParams.get('status') ?? '';
        if (status && !VALID_STATUSES.has(status)) return json(response, 400, { error: { code: 'invalid_status', message: 'Status filter is invalid.' } });
        const rows = status
          ? queries.listByStatus.all(status, limit, offset)
          : queries.list.all(limit, offset);
        const total = status
          ? queries.countByStatus.get(status).total
          : queries.count.get().total;
        return json(response, 200, { items: rows.map(publicSubmission), pagination: { limit, offset, total } });
      }

      const itemMatch = url.pathname.match(/^\/v1\/submissions\/([0-9a-f-]{36})$/);
      if (itemMatch && request.method === 'GET') {
        const row = queries.get.get(itemMatch[1]);
        return row ? json(response, 200, { submission: publicSubmission(row) }) : json(response, 404, { error: { code: 'not_found', message: 'Submission not found.' } });
      }
      if (itemMatch && request.method === 'PATCH') {
        const body = await readJson(request);
        if (!body || typeof body !== 'object' || Array.isArray(body) || Object.keys(body).some((key) => key !== 'status') || !VALID_STATUSES.has(body.status)) {
          return json(response, 400, { error: { code: 'invalid_status', message: 'Status must be new, read, replied, spam, or archived.' } });
        }
        const updatedAt = new Date().toISOString();
        const row = queries.update.get(body.status, updatedAt, itemMatch[1]);
        return row ? json(response, 200, { submission: publicSubmission(row) }) : json(response, 404, { error: { code: 'not_found', message: 'Submission not found.' } });
      }
    }

    return json(response, 404, { error: { code: 'not_found', message: 'Route not found.' } });
  };

  const server = createServer({
    headersTimeout: 10_000,
    requestTimeout: 30_000,
    connectionsCheckingInterval: 1_000,
  }, (request, response) => {
    const origin = request.headers.origin ?? '';
    const cors = corsHeaders(origin);
    void handleRequest(request, response, origin, cors).catch((error) => {
      if (response.destroyed) return;
      if (error.status) {
        return json(response, error.status, { error: { code: error.code, message: error.message } },
          error.status === 413 ? { ...cors, connection: 'close' } : cors);
      }
      if (response.headersSent) return response.destroy();
      console.error('Contact Form could not complete a request.');
      return json(response, 500, { error: { code: 'internal_error', message: 'Request failed.' } }, cors);
    });
  });
  let closing;

  return {
    config,
    database,
    server,
    listen: () => new Promise((resolveListen, reject) => {
      server.once('error', reject);
      server.listen(config.port, config.host, () => {
        server.off('error', reject);
        resolveListen(server.address());
      });
    }),
    close: () => closing ??= new Promise((resolveClose, reject) => server.close((error) => {
      notificationShutdown.abort();
      database.close();
      if (error && error.code !== 'ERR_SERVER_NOT_RUNNING') reject(error);
      else resolveClose();
    })),
  };
}

const invokedDirectly = process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (invokedDirectly) {
  const app = createContactFormApp();
  const address = await app.listen();
  console.log(`Kujo Contact Form listening at http://${app.config.host}:${address.port}`);
  const shutdown = async () => { await app.close(); process.exit(0); };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
}
