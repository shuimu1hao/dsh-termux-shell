import assert from 'node:assert/strict';
import { mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { installSessionPersistenceFallback, isHardLinkDenied, publishMaterializationByRename } from '../lib/compat.js';

test('isHardLinkDenied recognises the Android denial codes', () => {
	assert.equal(isHardLinkDenied({ code: 'EACCES' }), true);
	assert.equal(isHardLinkDenied({ code: 'EPERM' }), true);
	assert.equal(isHardLinkDenied({ code: 'EMLINK' }), true);
	assert.equal(isHardLinkDenied({ code: 'EEXIST' }), false);
	assert.equal(isHardLinkDenied(new Error('boom')), false);
});

async function directory() {
	return await mkdtemp(join(tmpdir(), 'dsh-termux-compat-'));
}

function fakePersistence(dir, { failWith } = {}) {
	const calls = [];
	const finalPath = join(dir, 'session.v4.jsonl.zstd');
	return {
		calls,
		finalPath,
		locate(meta) {
			calls.push(['locate']);
			return { kind: 'jsonl', path: finalPath };
		},
		async encodeMaterialization(meta, inheritedEventCount, events) {
			calls.push(['encode', meta.id, inheritedEventCount, events.length]);
			return 'encoded-log\n';
		},
		async writeSyncedTempFile(path, content) {
			calls.push(['write', path, content]);
			const temporary = `${path}.tmp`;
			await writeFile(temporary, content);
			return temporary;
		},
		async syncDirPosix(path) {
			calls.push(['sync', path]);
		},
		async materialize(meta, inheritedEventCount, events) {
			calls.push(['materialize', meta.id, inheritedEventCount, events.length]);
			if (failWith !== undefined) throw Object.assign(new Error('EACCES: permission denied, link'), { code: failWith });
			await writeFile(finalPath, 'linked-log\n');
		}
	};
}

test('a refused materialize is republished by rename', async () => {
	const dir = await directory();
	const persistence = fakePersistence(dir, { failWith: 'EACCES' });
	const uninstall = installSessionPersistenceFallback(persistence, { platform: 'android' });

	await persistence.materialize({ id: 'session-1' }, 0, [{ seq: 0 }, { seq: 1 }]);

	assert.equal(await readFile(persistence.finalPath, 'utf8'), 'encoded-log\n');
	assert.deepEqual(persistence.calls, [
		['materialize', 'session-1', 0, 2],
		['locate'],
		['encode', 'session-1', 0, 2],
		['write', persistence.finalPath, 'encoded-log\n'],
		['sync', dir]
	]);
	uninstall();
});

test('a successful materialize is left untouched', async () => {
	const dir = await directory();
	const persistence = fakePersistence(dir);
	const uninstall = installSessionPersistenceFallback(persistence, { platform: 'android' });

	await persistence.materialize({ id: 'session-2' }, 0, []);
	assert.equal(await readFile(persistence.finalPath, 'utf8'), 'linked-log\n');
	assert.deepEqual(persistence.calls, [['materialize', 'session-2', 0, 0]]);
	uninstall();
});

test('non-link errors still propagate', async () => {
	const dir = await directory();
	const persistence = fakePersistence(dir, { failWith: 'EIO' });
	installSessionPersistenceFallback(persistence, { platform: 'android' });
	await assert.rejects(persistence.materialize({ id: 'session-3' }, 0, []), /EACCES: permission denied/);
});

test('publishMaterializationByRename refuses to replace an existing artifact', async () => {
	const dir = await directory();
	const persistence = fakePersistence(dir);
	await writeFile(persistence.finalPath, 'existing\n');
	await assert.rejects(publishMaterializationByRename(persistence, { meta: { id: 'session-4' }, inheritedEventCount: 0, events: [] }), /refusing to replace/);
	assert.equal(await readFile(persistence.finalPath, 'utf8'), 'existing\n');
});

test('install is a no-op off android, without the service, and stacks once', async () => {
	const dir = await directory();
	const offAndroid = fakePersistence(dir);
	installSessionPersistenceFallback(offAndroid, { platform: 'linux' })();
	assert.equal(offAndroid.materialize.__termuxRenameFallback, undefined);

	installSessionPersistenceFallback(undefined)();

	const persistence = fakePersistence(dir);
	const first = installSessionPersistenceFallback(persistence, { platform: 'android' });
	const patched = persistence.materialize;
	installSessionPersistenceFallback(persistence, { platform: 'android' })();
	assert.equal(persistence.materialize, patched);
	first();
	assert.notEqual(persistence.materialize, patched);
});
