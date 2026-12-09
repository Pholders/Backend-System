// A pharmacy uploading, replacing and removing its company logo. The
// database and the file store are stubbed: nothing here touches either.
//
// Run with: node tests/pharmacyLogo.test.js
const assert = require('assert');
const db = require('../config/db');
const storage = require('../services/storage');

// The pharmacy row, as the stubbed database holds it.
let row;
const sent = [];
db.query = async (sql, params) => {
  sent.push({ sql, params });
  if (/SELECT \* FROM pharmacies WHERE id/.test(sql)) {
    return { rows: params[0] === row.id ? [{ ...row }] : [], rowCount: 1 };
  }
  if (/UPDATE pharmacies/.test(sql)) {
    if (params[params.length - 1] !== row.id) return { rows: [], rowCount: 0 };
    row = { ...row, profile_image: params[0] };
    return { rows: [{ ...row }], rowCount: 1 };
  }
  return { rows: [], rowCount: 0 };
};

// The file store, in memory.
const files = new Map();
storage.put = async (file, folder, name) => {
  const key = `${folder}/${name}`;
  files.set(key, { buffer: file.buffer, contentType: file.mimetype });
  return key;
};
storage.get = async (key) => {
  if (!files.has(key)) throw Object.assign(new Error('missing'), { code: 'STORAGE_NOT_FOUND' });
  return files.get(key);
};
storage.remove = async (key) => { files.delete(key); };

const PharmacyController = require('../controllers/pharmacyController');

let passed = 0;
const failures = [];
const tests = [];
const it = (label, fn) => tests.push({ label, fn });

function fakeRes() {
  return {
    statusCode: 200,
    body: null,
    headers: {},
    status(code) { this.statusCode = code; return this; },
    json(body) { this.body = body; return this; },
    setHeader(k, v) { this.headers[k] = v; },
    send(body) { this.body = body; return this; },
  };
}

const request = (extra = {}) => ({
  user: { id: 17, role: 'pharmacy' },
  protocol: 'https',
  get: (h) => (h === 'host' ? 'api.example.test' : undefined),
  headers: {},
  ip: '127.0.0.1',
  connection: { remoteAddress: '127.0.0.1' },
  socket: { remoteAddress: '127.0.0.1' },
  ...extra,
});

const PNG = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(32)]);
const JPEG = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff]), Buffer.alloc(32)]);
const upload = (buffer, mimetype = 'image/png') => ({ buffer, mimetype, originalname: 'logo.png' });

const reset = () => {
  row = { id: 17, email: 'p@x.test', profile_image: null };
  files.clear();
  sent.length = 0;
};

it('a PNG is stored and its URL saved on the pharmacy', async () => {
  reset();
  const res = fakeRes();
  await PharmacyController.uploadLogo(request({ file: upload(PNG) }), res);
  assert.strictEqual(res.statusCode, 200, JSON.stringify(res.body));
  const url = res.body.data.profile_image;
  assert.match(url, /^https:\/\/api\.example\.test\/api\/users\/pharmacy\/logos\/pharmacy_17_\d+_[0-9a-f]{16}\.png$/);
  assert.strictEqual(row.profile_image, url);
  assert.strictEqual(files.size, 1);
});

it('the stored logo is served back with its image type', async () => {
  reset();
  const up = fakeRes();
  await PharmacyController.uploadLogo(request({ file: upload(JPEG, 'image/jpeg') }), up);
  const filename = up.body.data.profile_image.split('/').pop();
  const res = fakeRes();
  await PharmacyController.serveLogo({ params: { filename } }, res);
  assert.strictEqual(res.statusCode, 200);
  assert.strictEqual(res.headers['Content-Type'], 'image/jpeg');
  assert.ok(Buffer.isBuffer(res.body) && res.body.equals(JPEG));
});

it('a new logo replaces the old one and the old file is removed', async () => {
  reset();
  const first = fakeRes();
  await PharmacyController.uploadLogo(request({ file: upload(PNG) }), first);
  const second = fakeRes();
  await PharmacyController.uploadLogo(request({ file: upload(JPEG, 'image/jpeg') }), second);
  assert.strictEqual(second.statusCode, 200);
  assert.notStrictEqual(first.body.data.profile_image, second.body.data.profile_image);
  assert.strictEqual(files.size, 1);
  assert.match([...files.keys()][0], /\.jpg$/);
});

it('a file that is not really an image is refused, whatever it claims', async () => {
  reset();
  const res = fakeRes();
  await PharmacyController.uploadLogo(
    request({ file: upload(Buffer.from('<svg onload="alert(1)"></svg>'), 'image/png') }), res);
  assert.strictEqual(res.statusCode, 400);
  assert.match(res.body.message, /JPEG, PNG or WEBP/);
  assert.strictEqual(files.size, 0);
  assert.strictEqual(row.profile_image, null);
});

it('no file is a 400', async () => {
  reset();
  const res = fakeRes();
  await PharmacyController.uploadLogo(request(), res);
  assert.strictEqual(res.statusCode, 400);
  assert.match(res.body.message, /field: logo/);
});

it('if saving the URL fails, the uploaded file is cleaned up', async () => {
  reset();
  // The model keeps its own reference to db.query, so fail the model call.
  const Pharmacy = require('../models/Pharmacy');
  const realUpdate = Pharmacy.update;
  Pharmacy.update = async () => { throw new Error('db down'); };
  try {
    const res = fakeRes();
    await PharmacyController.uploadLogo(request({ file: upload(PNG) }), res);
    assert.strictEqual(res.statusCode, 500);
    assert.strictEqual(files.size, 0);
  } finally {
    Pharmacy.update = realUpdate;
  }
});

it('removing the logo clears it and deletes the file', async () => {
  reset();
  await PharmacyController.uploadLogo(request({ file: upload(PNG) }), fakeRes());
  const res = fakeRes();
  await PharmacyController.removeLogo(request(), res);
  assert.strictEqual(res.statusCode, 200);
  assert.strictEqual(res.body.data.profile_image, null);
  assert.strictEqual(row.profile_image, null);
  assert.strictEqual(files.size, 0);
});

it('removing when there is no logo succeeds and changes nothing', async () => {
  reset();
  const res = fakeRes();
  await PharmacyController.removeLogo(request(), res);
  assert.strictEqual(res.statusCode, 200);
  assert.ok(!sent.some((q) => /UPDATE pharmacies/.test(q.sql)));
});

it('a logo URL from elsewhere is cleared but never deleted from our store', async () => {
  reset();
  row.profile_image = 'https://cdn.example.org/pharmacy-logos/other.png';
  files.set('pharmacy-logos/other.png', { buffer: PNG });
  const res = fakeRes();
  await PharmacyController.removeLogo(request(), res);
  assert.strictEqual(res.statusCode, 200);
  assert.ok(files.has('pharmacy-logos/other.png'));
});

it('an unknown or unsafe logo path is refused', async () => {
  reset();
  const missing = fakeRes();
  await PharmacyController.serveLogo({ params: { filename: 'nope.png' } }, missing);
  assert.strictEqual(missing.statusCode, 404);
  const unsafe = fakeRes();
  await PharmacyController.serveLogo({ params: { filename: '../avatars/x.png' } }, unsafe);
  assert.strictEqual(unsafe.statusCode, 400);
});

(async () => {
  for (const { label, fn } of tests) {
    try {
      await fn();
      passed++;
      console.log(`  ok  ${label}`);
    } catch (error) {
      failures.push({ label, message: error.message });
      console.log(`  FAIL ${label}\n       ${error.message}`);
    }
  }
  console.log(`\n${passed} passed, ${failures.length} failed`);
  process.exit(failures.length ? 1 : 0);
})();
