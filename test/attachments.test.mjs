/**
 * Adapter-level attachment tests (task-10).
 *
 * Covers: extracting content-addressed attachment refs from session logs,
 * scanning a workspace for refs, verifying local objects at
 * `<dshHome>/attachments/v1/objects/<first2>/<sha256>` (hash + ref `bytes`
 * size), reading, and atomic/no-overwrite/repair writes.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { writeFile } from 'node:fs/promises';
import {
  DshDataAdapter,
  extractAttachmentRefs,
} from '../lib/dsh-data.js';
import { makeDshFixture, sha256 } from './support/hub-fixture.mjs';

const T = 1_700_000_700_000;

function ev(type, seq, data, extra = {}) {
  return { type, seq, time: T + seq, data, ...extra };
}

function ref(sha, bytes, extra = {}) {
  return { attachmentId: `sha256:${sha}`, mediaType: 'image/png', width: 64, height: 48, bytes, ...extra };
}

function userMessage(seq, text = 'look') {
  return ev(
    'user/message',
    seq,
    { id: 'm1', role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text }] },
    { surfaceOp: 'append' },
  );
}

function textOf(header, events) {
  return `${JSON.stringify(header)}\n${events.map((event) => JSON.stringify(event)).join('\n')}\n`;
}

function headerOf({ id, cwd }) {
  return { type: 'session', version: 4, id, createdAt: T, cwd, isSeeded: false, delegationDepth: 0 };
}

// ---------------------------------------------------------------------------
// extractAttachmentRefs
// ---------------------------------------------------------------------------

test('extractAttachmentRefs walks nested event payloads, dedupes shas, and ignores malformed refs', () => {
  const a = 'a'.repeat(64);
  const b = 'b'.repeat(64);
  const c = 'c'.repeat(64);
  const events = [
    ev('turn/start', 0, { turn: 1 }),
    ev(
      'user/message',
      1,
      {
        id: 'm1',
        role: 'user',
        source: { kind: 'user' },
        content: [
          { type: 'text', text: 'see image' },
          { type: 'image', ...ref(a, 123, { name: 'one.png' }) },
        ],
      },
      { surfaceOp: 'append' },
    ),
    ev('tool/result', 2, {
      toolCallId: 't1',
      content: [
        { type: 'text', text: 'output' },
        { type: 'image', ...ref(b, 456) },
        // Same sha again with the same size -> one ref.
        { type: 'image', ...ref(a, 123) },
        // Invalid attachment ids are not syncable refs and are ignored.
        { type: 'image', attachmentId: 'sha256:not-hex', bytes: 10 },
        { type: 'image', attachmentId: 'md5:abc', bytes: 10 },
        { type: 'image', attachmentId: `sha256:${c.toUpperCase()}`, bytes: 10 },
      ],
    }),
    ev('turn/end', 3, { turn: 1 }),
  ];
  const text = textOf(headerOf({ id: 'session-refs', cwd: '/ws' }), events);
  assert.deepEqual(extractAttachmentRefs(text), [
    { sha256: a, size: 123 },
    { sha256: b, size: 456 },
  ]);
  // Accepts artifact bytes too; no attachmentId -> empty.
  assert.deepEqual(extractAttachmentRefs(Buffer.from(text, 'utf8')).length, 2);
  assert.deepEqual(extractAttachmentRefs(textOf(headerOf({ id: 's', cwd: '/ws' }), [ev('turn/start', 0, { turn: 1 })])), []);
  assert.deepEqual(extractAttachmentRefs('not json at all\n{"broken"'), []);
  // A sha referenced with conflicting size hints loses the size hint.
  const conflicting = textOf(headerOf({ id: 's2', cwd: '/ws' }), [
    ev('turn/start', 0, { turn: 1 }),
    ev('tool/result', 1, { content: [ref(a, 10)] }),
    ev('tool/result', 2, { content: [ref(a, 11)] }),
    ev('turn/end', 3, { turn: 1 }),
  ]);
  assert.deepEqual(extractAttachmentRefs(conflicting), [{ sha256: a }]);
});

// ---------------------------------------------------------------------------
// scan + inspect/read
// ---------------------------------------------------------------------------

test('scan exposes attachment refs; inspectAttachments verifies hash/size; readAttachment verifies bytes', async (t) => {
  const fixture = await makeDshFixture('dsh-attachments-');
  t.after(() => fixture.dispose());
  const workspace = await fixture.addWorkspace({ id: 'ws-1', title: 'Attachments', path: join(fixture.home, 'workspace') });

  const goodData = Buffer.from('good-image-bytes');
  const goodSha = sha256(goodData);
  const wrongBytesRefData = Buffer.from('actual-size-is-17'); // 17 bytes
  const wrongBytesSha = sha256(wrongBytesRefData);
  const missingData = Buffer.from('missing-image-bytes');
  const missingSha = sha256(missingData);
  const corruptData = Buffer.from('what-is-at-this-path');
  const corruptSha = sha256(Buffer.from('the-expected-content'));
  await fixture.putAttachment(goodSha, goodData);
  await fixture.putAttachment(wrongBytesSha, wrongBytesRefData);
  await fixture.putAttachment(corruptSha, corruptData); // wrong content at this shas path

  const events = [
    ev('turn/start', 0, { turn: 1 }),
    ev(
      'user/message',
      1,
      {
        id: 'm1',
        role: 'user',
        source: { kind: 'user' },
        content: [
          { type: 'text', text: 'images' },
          { type: 'image', ...ref(goodSha, goodData.length) },
          { type: 'image', ...ref(wrongBytesSha, 999) },
        ],
      },
      { surfaceOp: 'append' },
    ),
    ev('tool/result', 2, {
      toolCallId: 't1',
      content: [{ type: 'image', ...ref(missingSha, missingData.length) }, { type: 'image', ...ref(corruptSha, corruptData.length) }],
    }),
    ev('turn/end', 3, { turn: 1 }),
  ];
  await fixture.addSession(workspace, { id: 'session-with-images', events });

  const scan = await fixture.adapter.scanWorkspace('ws-1', { syncFiles: false });
  assert.deepEqual(scan.sessions.map((session) => session.id), ['session-with-images']);
  const refs = scan.sessions[0].attachments;
  assert.deepEqual(refs, [
    { sha256: goodSha, size: goodData.length },
    { sha256: wrongBytesSha, size: 999 },
    { sha256: missingSha, size: missingData.length },
    { sha256: corruptSha, size: corruptData.length },
  ]);
  // Second scan uses the stat-keyed session cache and still exposes the refs.
  const scanAgain = await fixture.adapter.scanWorkspace('ws-1', { syncFiles: false });
  assert.deepEqual(scanAgain.sessions[0].attachments, refs);

  const inspection = await fixture.adapter.inspectAttachments(refs);
  assert.deepEqual(inspection.present, { [goodSha]: { size: goodData.length } });
  const reasons = new Map(inspection.missing.map((entry) => [entry.sha256, entry.reason]));
  assert.equal(reasons.get(wrongBytesSha), 'size-mismatch');
  assert.equal(reasons.get(missingSha), 'missing');
  assert.equal(reasons.get(corruptSha), 'hash-mismatch');

  const read = await fixture.adapter.readAttachment(goodSha);
  assert.equal(read.size, goodData.length);
  assert.ok(read.data.equals(goodData));
  await assert.rejects(fixture.adapter.readAttachment(missingSha), (error) => error.code === 'attachment-missing');
  await assert.rejects(fixture.adapter.readAttachment(corruptSha), (error) => error.code === 'invalid-attachment');
  await assert.rejects(fixture.adapter.readAttachment('../etc'), (error) => error.code === 'invalid-attachment');
});

// ---------------------------------------------------------------------------
// writeAttachment
// ---------------------------------------------------------------------------

test('writeAttachment is atomic/idempotent, repairs a corrupt content-addressed object, and rejects bad input', async (t) => {
  const fixture = await makeDshFixture('dsh-attachments-write-');
  t.after(() => fixture.dispose());

  const data = Buffer.from('attachment-object-bytes');
  const sha = sha256(data);
  const expectedPath = join(fixture.home, 'attachments', 'v1', 'objects', sha.slice(0, 2), sha);

  const first = await fixture.adapter.writeAttachment(sha, data);
  assert.deepEqual(first, { written: true, exists: false, size: data.length });
  assert.ok((await fixture.readAttachment(sha)).equals(data));
  assert.equal(await fixture.attachmentExists(sha), true);

  // Identical existing object: no rewrite.
  const second = await fixture.adapter.writeAttachment(sha, data);
  assert.deepEqual(second, { written: false, exists: true, size: data.length });

  // Corrupt bytes at the content-addressed path are repaired atomically.
  await writeFile(expectedPath, 'corrupted!');
  assert.equal((await fixture.adapter.inspectAttachments([{ sha256: sha, size: data.length }])).missing[0].reason, 'hash-mismatch');
  const repaired = await fixture.adapter.writeAttachment(sha, data);
  assert.deepEqual(repaired, { written: true, exists: true, repaired: true, size: data.length });
  assert.ok((await fixture.readAttachment(sha)).equals(data));
  assert.equal((await fixture.adapter.inspectAttachments([{ sha256: sha, size: data.length }])).present[sha].size, data.length);

  // Wrong content for the claimed sha / bad sha / bad data are rejected.
  await assert.rejects(
    fixture.adapter.writeAttachment(sha, Buffer.from('different')),
    (error) => error.code === 'invalid-attachment',
  );
  await assert.rejects(
    fixture.adapter.writeAttachment('../../escape', data),
    (error) => error.code === 'invalid-attachment',
  );
  await assert.rejects(
    fixture.adapter.writeAttachment(sha, 'not-bytes'),
    (error) => error.code === 'invalid-attachment',
  );

  // Size hint from the session ref is enforced on read/inspect (DSH validates
  // stored bytes against ref.bytes).
  const sizeCheck = await fixture.adapter.inspectAttachments([{ sha256: sha, size: data.length + 1 }]);
  assert.equal(sizeCheck.missing[0].reason, 'size-mismatch');
  assert.deepEqual(sizeCheck.present, {});

  // An older adapter instance sees the freshly written object (no stale cache).
  const other = new DshDataAdapter({
    workspaceRegistry: fixture.registry,
    sessionPersistence: fixture.persistence,
    agents: fixture.agents,
    sessions: fixture.sessions,
    dshHome: fixture.home,
    logger: { debug() {}, info() {}, warn() {}, error() {} },
  });
  assert.deepEqual(await other.inspectAttachments([{ sha256: sha, size: data.length }]).then((r) => r.present), {
    [sha]: { size: data.length },
  });
});
