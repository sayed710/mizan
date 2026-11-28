import { createHash } from 'node:crypto';

const ALLOWED_MIME = new Set(['application/pdf', 'application/xml', 'text/xml']);
const MAX_FILES = 8;
const MAX_FILE_BYTES = 2 * 1024 * 1024;
const MAX_SENDER_LEN = 320;
const MAX_FILENAME_LEN = 255;
const SENDER_RE = /^[^\s@,;<>()[\]\\"]+@[^\s@,;<>()[\]\\"]+\.[^\s@,;<>()[\]\\"]+$/;
const BASE64_RE = /^[A-Za-z0-9+/]+={0,2}$/;
const CONTROL_CHAR_RE = /[\x00-\x1f\x7f]/;

function isPlainObject(v) {
  return Boolean(v) && typeof v === 'object' && !Array.isArray(v);
}

export function normalizeVendorBillMailInput(body) {
  if (!isPlainObject(body)) {
    return { ok: false, status: 400, error: 'Request body must be a JSON object' };
  }

  if (typeof body.alias !== 'string') {
    return { ok: false, status: 400, error: 'alias must be a string' };
  }
  const alias = body.alias.trim().toLowerCase();
  if (!alias || CONTROL_CHAR_RE.test(alias)) {
    return { ok: false, status: 400, error: 'alias is invalid' };
  }

  if (typeof body.sender !== 'string') {
    return { ok: false, status: 400, error: 'sender must be a string' };
  }
  const sender = body.sender.trim();
  if (!sender || sender.length > MAX_SENDER_LEN || CONTROL_CHAR_RE.test(sender) || !SENDER_RE.test(sender)) {
    return { ok: false, status: 400, error: 'sender must be a single valid email address' };
  }

  if (!Array.isArray(body.files) || body.files.length < 1 || body.files.length > MAX_FILES) {
    return { ok: false, status: 400, error: `files must contain between 1 and ${MAX_FILES} items` };
  }

  const files = [];
  for (const item of body.files) {
    if (!isPlainObject(item)) {
      return { ok: false, status: 400, error: 'Each file entry must be an object' };
    }
    if (typeof item.name !== 'string') {
      return { ok: false, status: 400, error: 'File name must be a string' };
    }
    const name = item.name.trim();
    if (
      !name ||
      name.length > MAX_FILENAME_LEN ||
      CONTROL_CHAR_RE.test(name) ||
      name.includes('/') ||
      name.includes('\\') ||
      name.includes('..') ||
      name === '.'
    ) {
      return { ok: false, status: 400, error: 'File name must be a valid basename' };
    }

    if (typeof item.type !== 'string' || !ALLOWED_MIME.has(item.type)) {
      return { ok: false, status: 400, error: 'Unsupported file MIME type' };
    }

    if (typeof item.base64 !== 'string' || !item.base64 || item.base64.length % 4 !== 0 || !BASE64_RE.test(item.base64)) {
      return { ok: false, status: 400, error: 'File base64 must be canonical non-empty base64' };
    }

    const decoded = Buffer.from(item.base64, 'base64');
    if (decoded.length === 0 || decoded.length > MAX_FILE_BYTES || decoded.toString('base64') !== item.base64) {
      return { ok: false, status: 400, error: 'File base64 is invalid or exceeds 2 MiB' };
    }

    files.push({
      name,
      type: item.type,
      size: decoded.length,
      data: `data:${item.type};base64,${item.base64}`,
    });
  }

  const bodyHash = createHash('sha256')
    .update(JSON.stringify({ alias, sender, files }))
    .digest('hex');

  return { ok: true, alias, sender, files, bodyHash };
}
