import { createHash } from 'node:crypto';
import {
  VENDOR_BILL_MAX_FILES,
  validateVendorBillSourceFile,
} from '../src/models/vendorBillMail.js';

const MAX_SENDER_LEN = 320;
const SENDER_RE = /^[^\s@,;<>()[\]\\"]+@[^\s@,;<>()[\]\\"]+\.[^\s@,;<>()[\]\\"]+$/;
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

  if (!Array.isArray(body.files) || body.files.length < 1 || body.files.length > VENDOR_BILL_MAX_FILES) {
    return { ok: false, status: 400, error: `files must contain between 1 and ${VENDOR_BILL_MAX_FILES} items` };
  }

  const files = [];
  for (const item of body.files) {
    const checked = validateVendorBillSourceFile(item, { fromAdapter: true });
    if (!checked.ok) {
      return { ok: false, status: 400, error: checked.error };
    }
    files.push(checked.file);
  }

  const bodyHash = createHash('sha256')
    .update(JSON.stringify({ alias, sender, files }))
    .digest('hex');

  return { ok: true, alias, sender, files, bodyHash };
}
