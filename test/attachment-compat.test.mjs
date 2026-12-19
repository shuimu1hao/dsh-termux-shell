import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, readdirSync, writeFileSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileLeafName, installAttachmentStoreCompat } from '../lib/attachment-compat.js';

/** AttachmentError stand-in with the same constructor shape and stable code. */
class FakeAttachmentError extends Error {
	constructor(message, code, options) {
		super(message, options);
		this.name = 'AttachmentError';
		this.code = code;
	}
}

const sha256 = (data) => createHash('sha256').update(data).digest('hex');

/** A local-store stand-in whose original save methods must never be called. */
function fakeStore(root, extra = {}) {
	const original = async () => { throw new Error('the original publication path must not run on Android'); };
	return {
		root,
		imageLimits: { maxImagesPerMessage: 2, maxMessageImageBytes: 1000, mediaTypes: ['image/png'] },
		normalizationPolicy: {},
		saveImage: original,
		saveImages: original,
		saveFile: original,
		saveFileStream: original,
		...extra
	};
}

/** prepareImageFile stand-in: identity normalization with a real digest ref. */
const fakePrepare = async (input) => ({
	data: input.data,
	ref: {
		attachmentId: `sha256:${sha256(input.data)}`,
		mediaType: input.mediaType,
		width: 1,
		height: 1,
		bytes: input.data.byteLength
	}
});

function fixture() {
	const base = mkdtempSync(join(tmpdir(), 'dsh-termux-attachment-'));
	const root = join(base, 'attachments', 'v1');
	return { base, root };
}

const install = (store, extra = {}) => installAttachmentStoreCompat(store, {
	platform: 'android',
	prepareImageFile: fakePrepare,
	AttachmentError: FakeAttachmentError,
	...extra
});

test('saveFile publishes a digest-verified object and readable alias', async () => {
	const { base, root } = fixture();
	try {
		const store = fakeStore(root);
		const uninstall = await install(store);
		const data = Buffer.from('word document bytes');
		const ref = await store.saveFile({ data, name: 'C:\\Users\\x\\报告.docx' });

		assert.equal(ref.attachmentId, `sha256:${sha256(data)}`);
		assert.equal(ref.name, '报告.docx');
		assert.equal(ref.bytes, data.byteLength);
		const object = join(root, 'file-objects', ref.attachmentId.slice(7, 9), ref.attachmentId.slice(7));
		const alias = join(root, 'files', ref.attachmentId.slice(7, 9), ref.attachmentId.slice(7), '报告.docx');
		assert.deepEqual(readFileSync(object), data);
		assert.deepEqual(readFileSync(alias), data);
		uninstall();
	} finally {
		rmSync(base, { recursive: true, force: true });
	}
});

test('saveFile deduplicates identical content and refuses corrupt objects', async () => {
	const { base, root } = fixture();
	try {
		const store = fakeStore(root);
		const uninstall = await install(store);
		const data = Buffer.from('same bytes');
		const first = await store.saveFile({ data, name: 'a.bin' });
		const second = await store.saveFile({ data, name: 'a.bin' });
		assert.deepEqual(second, first);

		const other = Buffer.from('different bytes');
		const sha = sha256(other);
		const object = join(root, 'file-objects', sha.slice(0, 2), sha);
		mkdirSync(join(root, 'file-objects', sha.slice(0, 2)), { recursive: true });
		writeFileSync(object, 'corrupt');
		await assert.rejects(store.saveFile({ data: other, name: 'b.bin' }), { code: 'ATTACHMENT_CORRUPT' });
		uninstall();
	} finally {
		rmSync(base, { recursive: true, force: true });
	}
});

test('saveFileStream stores chunked bytes and honors abort without leaving staging files', async () => {
	const { base, root } = fixture();
	try {
		const store = fakeStore(root);
		const uninstall = await install(store);
		const chunks = [Buffer.from('audio-'), Buffer.from('frame-'), Buffer.from('data')];
		async function* source() { for (const chunk of chunks) yield chunk; }
		const ref = await store.saveFileStream({ data: source(), name: 'clip.mp3' });
		const whole = Buffer.concat(chunks);
		assert.equal(ref.attachmentId, `sha256:${sha256(whole)}`);
		assert.equal(ref.bytes, whole.byteLength);
		const alias = join(root, 'files', ref.attachmentId.slice(7, 9), ref.attachmentId.slice(7), 'clip.mp3');
		assert.deepEqual(readFileSync(alias), whole);

		const controller = new AbortController();
		controller.abort();
		await assert.rejects(
			store.saveFileStream({ data: source(), name: 'aborted.mp3', signal: controller.signal }),
			(error) => error.name === 'AbortError'
		);
		const staging = join(root, 'tmp');
		assert.deepEqual(readdirSync(staging), []);
		uninstall();
	} finally {
		rmSync(base, { recursive: true, force: true });
	}
});

test('saveImage publishes the prepared normalized object and returns its ref', async () => {
	const { base, root } = fixture();
	try {
		const store = fakeStore(root);
		const uninstall = await install(store);
		const data = Buffer.from('normalized png bytes');
		const ref = await store.saveImage({ data, mediaType: 'image/png', name: 'photo.png' });
		assert.equal(ref.attachmentId, `sha256:${sha256(data)}`);
		const object = join(root, 'objects', ref.attachmentId.slice(7, 9), ref.attachmentId.slice(7));
		assert.deepEqual(readFileSync(object), data);
		uninstall();
	} finally {
		rmSync(base, { recursive: true, force: true });
	}
});

test('saveImages keeps batch order and enforces batch limits', async () => {
	const { base, root } = fixture();
	try {
		const store = fakeStore(root);
		const uninstall = await install(store);
		const a = Buffer.from('first image');
		const b = Buffer.from('second image');
		const refs = await store.saveImages([
			{ data: a, mediaType: 'image/png' },
			{ data: b, mediaType: 'image/png' }
		]);
		assert.deepEqual(refs.map((ref) => ref.attachmentId), [`sha256:${sha256(a)}`, `sha256:${sha256(b)}`]);

		await assert.rejects(
			store.saveImages([
				{ data: a, mediaType: 'image/png' },
				{ data: b, mediaType: 'image/png' },
				{ data: a, mediaType: 'image/png' }
			]),
			{ code: 'TOO_MANY_IMAGES' }
		);
		await assert.rejects(store.saveImages([{ data: a, mediaType: 'image/gif' }]), { code: 'UNSUPPORTED_IMAGE_TYPE' });
		uninstall();
	} finally {
		rmSync(base, { recursive: true, force: true });
	}
});

test('the store own validateImageBatch stays authoritative when present', async () => {
	const { base, root } = fixture();
	try {
		const calls = [];
		const store = fakeStore(root, { validateImageBatch(inputs) { calls.push(inputs.length); } });
		const uninstall = await install(store);
		await store.saveImages([{ data: Buffer.from('x'), mediaType: 'image/gif' }]);
		assert.deepEqual(calls, [1]);
		uninstall();
	} finally {
		rmSync(base, { recursive: true, force: true });
	}
});

test('uninstall restores the original methods and is idempotent', async () => {
	const { base, root } = fixture();
	try {
		const store = fakeStore(root);
		const originals = Object.fromEntries(['saveImage', 'saveImages', 'saveFile', 'saveFileStream'].map((m) => [m, store[m]]));
		const uninstall = await install(store);
		for (const method of Object.keys(originals)) assert.notEqual(store[method], originals[method]);
		uninstall();
		uninstall();
		for (const method of Object.keys(originals)) assert.equal(store[method], originals[method]);
	} finally {
		rmSync(base, { recursive: true, force: true });
	}
});

test('leaves other platforms and non-file-backed providers untouched', async () => {
	const { base, root } = fixture();
	try {
		const linuxStore = fakeStore(root);
		const original = linuxStore.saveFile;
		const uninstallLinux = await installAttachmentStoreCompat(linuxStore, { platform: 'linux' });
		assert.equal(linuxStore.saveFile, original);
		uninstallLinux();

		const remoteStore = fakeStore(undefined);
		const remoteOriginal = remoteStore.saveFile;
		const uninstallRemote = await install(remoteStore);
		assert.equal(remoteStore.saveFile, remoteOriginal);
		uninstallRemote();
	} finally {
		rmSync(base, { recursive: true, force: true });
	}
});

test('fileLeafName matches the shipped sanitization contract', () => {
	assert.equal(fileLeafName(undefined), 'file');
	assert.equal(fileLeafName('/storage/emulated/0/DCIM/photo.jpg'), 'photo.jpg');
	assert.equal(fileLeafName('C:\\Users\\x\\报告.docx'), '报告.docx');
	assert.equal(fileLeafName('a<b>:c|d?e*f"g.txt'), 'a_b__c_d_e_f_g.txt');
	assert.equal(fileLeafName('CON'), '_CON');
	assert.equal(fileLeafName('...'), 'file');
	assert.equal(fileLeafName('trailing. '), 'trailing');
});
