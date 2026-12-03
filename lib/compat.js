/**
 * Termux/Android session-log publication compatibility.
 *
 * dsh materializes a session's JSONL log by writing a temporary file and
 * hard-linking it into place. Android refuses hard links on app-private and
 * shared storage (`EACCES`), so the first append of every session failed with
 * "EACCES: permission denied, link ...". This module wraps the mounted
 * `sessionPersistence` service: when publication is refused, it republishes the
 * same encoded content with an atomic rename instead.
 *
 * Only `materialize` is wrapped (the first-write path). Later appends use plain
 * file writes. The wrapper feature-detects the service internals it relies on
 * and leaves the service untouched when they are missing.
 *
 * @module dsh-termux-shell/compat
 */
import { lstat, rename, rm } from 'node:fs/promises';
import { dirname } from 'node:path';

const DENIED = new Set(['EACCES', 'EPERM', 'ENOTSUP', 'EOPNOTSUPP', 'EMLINK']);
const REQUIRED = ['materialize', 'locate', 'encodeMaterialization', 'writeSyncedTempFile', 'syncDirPosix'];

/** Whether an error means the kernel/filesystem refuses hard links. */
export function isHardLinkDenied(error) {
	return DENIED.has(error?.code);
}

/**
 * Republish one materialization with rename, after the hard-link attempt was
 * refused. The encoded content is deterministic for the given header/events.
 *
 * @param {object} persistence the mounted session persistence service
 * @param {{ meta: object, inheritedEventCount: number, events: object[] }} batch
 */
export async function publishMaterializationByRename(persistence, { meta, inheritedEventCount, events }) {
	const finalPath = persistence.locate(meta).path;
	try {
		await lstat(finalPath);
		const error = new Error(`refusing to replace an existing session artifact: ${finalPath}`);
		error.code = 'EEXIST';
		throw error;
	} catch (error) {
		if (error?.code !== 'ENOENT') throw error;
	}
	const content = await persistence.encodeMaterialization(meta, inheritedEventCount, events);
	const temporary = await persistence.writeSyncedTempFile(finalPath, content);
	try {
		await rename(temporary, finalPath);
	} catch (error) {
		await rm(temporary, { force: true }).catch(() => {});
		throw error;
	}
	await persistence.syncDirPosix(dirname(finalPath));
}

/**
 * Install the rename fallback on a session persistence service instance.
 *
 * @param {object} persistence the `sessionPersistence` service
 * @param {{ platform?: NodeJS.Platform }} [options]
 * @returns {() => void} idempotent uninstall function
 */
export function installSessionPersistenceFallback(persistence, options = {}) {
	if ((options.platform ?? process.platform) !== 'android') return () => {};
	if (persistence === null || persistence === undefined) return () => {};
	if (REQUIRED.some((key) => typeof persistence[key] !== 'function')) return () => {};

	const original = persistence.materialize;
	if (original.__termuxRenameFallback === true) return () => {};

	const patched = async function materializeWithRenameFallback(meta, inheritedEventCount, events) {
		try {
			return await original.call(this, meta, inheritedEventCount, events);
		} catch (error) {
			if (!isHardLinkDenied(error)) throw error;
			await publishMaterializationByRename(this, { meta, inheritedEventCount, events });
		}
	};
	patched.__termuxRenameFallback = true;
	persistence.materialize = patched;

	return () => {
		if (persistence.materialize === patched) persistence.materialize = original;
	};
}
