/**
 * Termux/Android attachment-publication compatibility.
 *
 * Every durable attachment write — Web GUI uploads (images, audio, documents),
 * `read_image`, office/MCP file intake — goes through the mounted
 * `attachments` service (`LocalAttachmentStore`). Its publication path has two
 * Android-fatal steps:
 *
 * 1. `ensureDurableHome` fsyncs every ancestor directory of `DSH_HOME` up to
 *    the filesystem root by opening each one read-only. On Android `/data/data`
 *    and above are not readable by the Termux uid, so the very first save fails
 *    with `EACCES: permission denied, open '/data/data'` — for every file type.
 * 2. Objects and display-name aliases are published with `link(2)`. Android
 *    refuses hard links on app-private storage (`EACCES`), the same refusal the
 *    session-log fallback in `./compat.js` already handles.
 *
 * This module wraps the four save methods on the mounted store instance and
 * publishes the same content-addressed layout with Android-safe primitives:
 * staged write + fsync, hard link when the filesystem allows it, atomic rename
 * when it does not, symlink/copy for display-name aliases, and directory fsync
 * only up to `DSH_HOME` (never into the unreadable system ancestors). Reads are
 * untouched: the original `readImage`/`readFileStream`/`readImageRequest`
 * verify digests over the same paths and work unchanged.
 *
 * Image normalization stays authoritative: the wrapper calls the host
 * package's own exported `prepareImageFile`, so admission limits, downscaling
 * and encoding are exactly the shipped policy. dsh itself is not modified;
 * every step feature-detects and the uninstall restores the original methods.
 *
 * @module dsh-termux-shell/attachment-compat
 */
import { createHash, randomUUID } from 'node:crypto';
import { createReadStream, existsSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { chmod, copyFile, link, mkdir, open, rename, rm, stat, symlink, unlink } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

/** Filesystem refusals that mean "hard links unavailable here", not a real I/O error. */
const LINK_DENIED = new Set(['EACCES', 'EPERM', 'ENOTSUP', 'EOPNOTSUPP', 'EMLINK', 'EXDEV']);
/** Directory fsync refusals tolerated as best-effort durability on Android. */
const SYNC_DENIED = new Set(['EACCES', 'EPERM', 'ENOTSUP', 'EOPNOTSUPP', 'EINVAL']);
const MARK = '__termuxAttachmentCompat';
const WRAPPED_METHODS = ['saveImage', 'saveImages', 'saveFile', 'saveFileStream'];

/** Whether one directory holds a package manifest with the expected name. */
function isPackageDir(candidate, name) {
	try {
		return JSON.parse(readFileSync(join(candidate, 'package.json'), 'utf8')).name === name;
	} catch (_unreadableManifest) {
		return false;
	}
}

/** Walk one anchor path's directory ancestors, yielding each `node_modules` directory. */
function* nodeModulesAncestors(anchor) {
	if (typeof anchor !== 'string' || anchor === '') return;
	let current = anchor.startsWith('file:') ? fileURLToPath(anchor) : anchor;
	if (existsSync(current) && statSync(current).isFile()) current = dirname(current);
	for (;;) {
		yield join(current, 'node_modules');
		const parent = dirname(current);
		if (parent === current) return;
		current = parent;
	}
}

/** Shallow scan of `$HOME` for separate dsh checkouts (`~/dsh-app`, `~/dsh`, …). */
function* homeInstallAncestors() {
	const home = process.env.HOME;
	if (typeof home !== 'string' || home === '') return;
	yield join(home, 'node_modules');
	let entries;
	try {
		entries = readdirSync(home, { withFileTypes: true });
	} catch (_unreadableHome) {
		return;
	}
	for (const entry of entries) {
		if (entry.isDirectory() === false || entry.name.startsWith('.') || entry.name === 'node_modules') continue;
		yield join(home, entry.name, 'node_modules');
	}
}

/**
 * Import one host package by its resolved entry file URL, so the plugin shares
 * the host's exact module instance regardless of bare-specifier resolution.
 */
async function importHostPackage(specifier) {
	for (const anchor of [process.argv[1], import.meta.url]) {
		try {
			return await import(createRequire(anchor).resolve(specifier));
		} catch (_unresolvableFromAnchor) {
			// Try the next anchor.
		}
	}
	for (const nodeModules of [...nodeModulesAncestors(process.argv[1]), ...nodeModulesAncestors(process.cwd()), ...homeInstallAncestors()]) {
		const candidate = join(nodeModules, ...specifier.split('/'));
		if (!isPackageDir(candidate, specifier)) continue;
		const manifest = JSON.parse(readFileSync(join(candidate, 'package.json'), 'utf8'));
		const entry = manifest.exports?.['.']?.default ?? manifest.exports?.['.'] ?? manifest.main ?? 'index.js';
		return await import(pathToFileURL(join(candidate, typeof entry === 'string' ? entry : 'index.js')));
	}
	throw new Error(`dsh-termux-shell: cannot locate ${specifier}`);
}

/** One stored file's digest, streamed so large objects never sit in memory. */
async function digestFile(path) {
	const hash = createHash('sha256');
	for await (const chunk of createReadStream(path)) hash.update(chunk);
	return hash.digest('hex');
}

async function exists(path) {
	try {
		await stat(path);
		return true;
	} catch (error) {
		if (error?.code === 'ENOENT') return false;
		throw error;
	}
}

/** fsync one directory handle; Android-refused ancestors are best-effort skips. */
async function syncDirectoryTolerant(path) {
	let handle;
	try {
		handle = await open(path, 'r');
	} catch (error) {
		if (SYNC_DENIED.has(error?.code)) return;
		throw error;
	}
	try {
		await handle.sync();
	} catch (error) {
		if (!SYNC_DENIED.has(error?.code)) throw error;
	} finally {
		await handle.close();
	}
}

/** Create one directory and sync its ancestors up to `boundary` (inclusive). */
async function ensureDirectory(path, boundary) {
	await mkdir(path, { recursive: true, mode: 0o700 });
	await chmod(path, 0o700);
	const stop = resolve(boundary);
	let level = dirname(path);
	for (;;) {
		await syncDirectoryTolerant(level);
		if (resolve(level) === stop || dirname(level) === level) return;
		level = dirname(level);
	}
}

/** Sync the publication directories from `level` up to (excluding) `root`. */
async function syncPublication(level, root) {
	const stop = resolve(root);
	while (resolve(level) !== stop) {
		await syncDirectoryTolerant(level);
		if (dirname(level) === level) return;
		level = dirname(level);
	}
}

/**
 * Publish one staged file at its immutable target: hard link when allowed,
 * atomic rename when Android refuses links, digest-verified EEXIST dedup.
 */
async function linkOrRename(staged, target, sha256, ErrorCtor) {
	try {
		await link(staged, target);
		await unlink(staged);
	} catch (error) {
		if (error?.code === 'EEXIST') {
			await rm(staged, { force: true });
			if (await digestFile(target) !== sha256) {
				throw new ErrorCtor('Stored attachment failed integrity verification.', 'ATTACHMENT_CORRUPT');
			}
			return;
		}
		if (!LINK_DENIED.has(error?.code)) throw error;
		await rename(staged, target);
	}
}

/** Stage bytes below `root/tmp`, fsync, then publish at the digest-derived target. */
async function publishBytes(root, boundary, target, data, sha256, ErrorCtor) {
	if (await exists(target)) {
		if (await digestFile(target) !== sha256) {
			throw new ErrorCtor('Stored attachment failed integrity verification.', 'ATTACHMENT_CORRUPT');
		}
		await chmod(target, 0o400);
		return;
	}
	await ensureDirectory(join(root, 'tmp'), boundary);
	const staged = join(root, 'tmp', randomUUID());
	const handle = await open(staged, 'wx', 0o600);
	try {
		await handle.writeFile(data);
		await handle.sync();
	} finally {
		await handle.close();
	}
	await ensureDirectory(dirname(target), boundary);
	try {
		await linkOrRename(staged, target, sha256, ErrorCtor);
		await chmod(target, 0o400);
		await syncPublication(dirname(target), root);
	} catch (error) {
		await rm(staged, { force: true });
		throw error;
	}
}

/** Stream chunks into a staging file while hashing, then publish at the derived target. */
async function publishStream(root, boundary, targetFor, data, signal, ErrorCtor) {
	await ensureDirectory(join(root, 'tmp'), boundary);
	const staged = join(root, 'tmp', randomUUID());
	const handle = await open(staged, 'wx', 0o600);
	const hash = createHash('sha256');
	let bytes = 0;
	try {
		for await (const chunk of data) {
			signal?.throwIfAborted();
			await handle.writeFile(chunk);
			hash.update(chunk);
			bytes += chunk.byteLength;
		}
		signal?.throwIfAborted();
		await handle.sync();
	} catch (error) {
		await handle.close().catch(() => {});
		await rm(staged, { force: true });
		throw error;
	}
	await handle.close();
	const sha256 = hash.digest('hex');
	const target = targetFor(sha256, bytes);
	if (await exists(target)) {
		await rm(staged, { force: true });
		if (await digestFile(target) !== sha256) {
			throw new ErrorCtor('Stored attachment failed integrity verification.', 'ATTACHMENT_CORRUPT');
		}
	} else {
		await ensureDirectory(dirname(target), boundary);
		try {
			await linkOrRename(staged, target, sha256, ErrorCtor);
			await chmod(target, 0o400);
			await syncPublication(dirname(target), root);
		} catch (error) {
			await rm(staged, { force: true });
			throw error;
		}
	}
	return { sha256, bytes };
}

/** Publish the display-name alias: hard link, then symlink, then copy. */
async function publishAlias(root, boundary, objectPath, aliasPath, sha256, ErrorCtor) {
	await ensureDirectory(dirname(aliasPath), boundary);
	if (await exists(aliasPath)) {
		if (await digestFile(aliasPath) !== sha256) {
			throw new ErrorCtor('Stored attachment failed integrity verification.', 'ATTACHMENT_CORRUPT');
		}
		return;
	}
	try {
		try {
			await link(objectPath, aliasPath);
		} catch (error) {
			if (error?.code === 'EEXIST') {
				if (await digestFile(aliasPath) !== sha256) {
					throw new ErrorCtor('Stored attachment failed integrity verification.', 'ATTACHMENT_CORRUPT');
				}
				return;
			}
			if (!LINK_DENIED.has(error?.code)) throw error;
			try {
				await symlink(objectPath, aliasPath);
			} catch (symlinkError) {
				if (symlinkError?.code === 'EEXIST') {
					if (await digestFile(aliasPath) !== sha256) {
						throw new ErrorCtor('Stored attachment failed integrity verification.', 'ATTACHMENT_CORRUPT');
					}
					return;
				}
				if (!LINK_DENIED.has(symlinkError?.code)) throw symlinkError;
				await copyFile(objectPath, aliasPath);
			}
		}
		await chmod(aliasPath, 0o400);
		await syncPublication(dirname(aliasPath), root);
	} catch (error) {
		if (error instanceof ErrorCtor) throw error;
		throw new ErrorCtor('Unable to persist attachment.', 'ATTACHMENT_WRITE_FAILED', { cause: error });
	}
}

const WINDOWS_DEVICE_NAME = /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])$/iu;

function utf8Prefix(value, maxBytes) {
	let bytes = 0;
	let prefix = '';
	for (const character of Buffer.from(value).toString('utf8')) {
		const characterBytes = Buffer.byteLength(character);
		if (bytes + characterBytes > maxBytes) break;
		prefix += character;
		bytes += characterBytes;
	}
	return prefix;
}

/**
 * Sanitize a display name exactly like the shipped file-store, so references
 * produced here pass the original read path's `ref.name === fileLeafName(ref.name)`
 * check. Kept in sync with `dsh-attachment-local/src/file-store.ts`.
 */
export function fileLeafName(value) {
	if (value === undefined) return 'file';
	const leaf = value.slice(Math.max(value.lastIndexOf('/'), value.lastIndexOf('\\')) + 1);
	let clean = leaf
		.replace(/[\u0000-\u001f\u007f]/g, '')
		.replace(/[<>:"|?*]/g, '_')
		.trim()
		.replace(/[. ]+$/u, '');
	if (WINDOWS_DEVICE_NAME.test(clean)) clean = `_${clean}`;
	clean = utf8Prefix(clean, 255).replace(/[. ]+$/u, '');
	return clean === '' || clean === '.' || clean === '..' ? 'file' : clean;
}

/**
 * Install Android-safe publication on a mounted local attachment store.
 *
 * @param {object} store the mounted `ctx.attachments` service
 * @param {{
 *   platform?: NodeJS.Platform,
 *   prepareImageFile?: Function,
 *   AttachmentError?: new (message: string, code: string, options?: { cause?: unknown }) => Error,
 *   logger?: { warn?: (message: string, meta?: unknown) => void, info?: (message: string, meta?: unknown) => void }
 * }} [options] test/install overrides
 * @returns {Promise<() => void>} idempotent uninstall restoring the original methods
 */
export async function installAttachmentStoreCompat(store, options = {}) {
	const platform = options.platform ?? process.platform;
	if (platform !== 'android') return () => {};
	if (store === null || typeof store !== 'object') return () => {};
	// A remote or otherwise non-file-backed provider must stay untouched.
	if (typeof store.root !== 'string' || !isAbsolute(store.root)) return () => {};
	if (WRAPPED_METHODS.some((method) => typeof store[method] !== 'function')) return () => {};
	if (store.saveImage[MARK] === true) return () => {};
	const logger = options.logger;

	let prepareImageFile = options.prepareImageFile;
	let ErrorCtor = options.AttachmentError;
	if (typeof prepareImageFile !== 'function' || typeof ErrorCtor !== 'function') {
		try {
			const [local, base] = await Promise.all([
				importHostPackage('@deepseek-ai/dsh-attachment-local'),
				importHostPackage('@deepseek-ai/dsh-attachment')
			]);
			prepareImageFile ??= local.prepareImageFile;
			ErrorCtor ??= base.AttachmentError;
		} catch (error) {
			logger?.warn?.('dsh-termux-shell: attachment uploads stay unavailable because the host attachment packages could not be loaded', { error });
			return () => {};
		}
	}
	if (typeof prepareImageFile !== 'function' || typeof ErrorCtor !== 'function') {
		logger?.warn?.('dsh-termux-shell: attachment uploads stay unavailable because the host attachment store exposes an unexpected shape');
		return () => {};
	}
	if (store.imageLimits === null || typeof store.imageLimits !== 'object'
		|| store.normalizationPolicy === null || typeof store.normalizationPolicy !== 'object') {
		logger?.warn?.('dsh-termux-shell: attachment uploads stay unavailable because the store policies are missing');
		return () => {};
	}

	const root = store.root;
	// DSH_HOME: the deepest ancestor whose durability this plugin still proofs.
	const boundary = dirname(dirname(resolve(root)));
	const asWriteError = (error) => error instanceof ErrorCtor
		? error
		: new ErrorCtor('Unable to persist attachment.', 'ATTACHMENT_WRITE_FAILED', { cause: error });
	const runLimited = typeof store.compression?.run === 'function'
		? (fn) => store.compression.run(fn)
		: (fn) => fn();
	const prepare = (input) => runLimited(() => prepareImageFile(input, store.imageLimits, store.normalizationPolicy));

	const objectPathFor = (sha256) => join(root, 'objects', sha256.slice(0, 2), sha256);
	const fileObjectPathFor = (sha256) => join(root, 'file-objects', sha256.slice(0, 2), sha256);
	const filePathFor = (sha256, name) => join(root, 'files', sha256.slice(0, 2), sha256, name);
	const shaOf = (ref) => String(ref.attachmentId).slice('sha256:'.length);

	function validateBatch(inputs) {
		if (typeof store.validateImageBatch === 'function') {
			store.validateImageBatch(inputs);
			return;
		}
		const limits = store.imageLimits;
		const bytes = inputs.reduce((sum, input) => sum + input.data.byteLength, 0);
		if (inputs.length > limits.maxImagesPerMessage) {
			throw new ErrorCtor('Image batch exceeds the configured image-count limit.', 'TOO_MANY_IMAGES');
		}
		if (bytes > limits.maxMessageImageBytes) {
			throw new ErrorCtor('Image batch exceeds the configured aggregate image-byte limit.', 'IMAGES_TOO_LARGE');
		}
		for (const input of inputs) {
			if (!limits.mediaTypes.includes(input.mediaType)) {
				throw new ErrorCtor(`Image type ${input.mediaType} is not accepted by this deployment.`, 'UNSUPPORTED_IMAGE_TYPE');
			}
		}
	}

	const originals = {};
	const replacements = {
		async saveImage(input) {
			const prepared = await prepare(input);
			const sha256 = shaOf(prepared.ref);
			try {
				await publishBytes(root, boundary, objectPathFor(sha256), prepared.data, sha256, ErrorCtor);
			} catch (error) {
				throw asWriteError(error);
			}
			return prepared.ref;
		},
		async saveImages(inputs) {
			validateBatch(inputs);
			const prepared = [];
			for (const input of inputs) prepared.push(await prepare(input));
			const refs = [];
			for (const image of prepared) {
				const sha256 = shaOf(image.ref);
				try {
					await publishBytes(root, boundary, objectPathFor(sha256), image.data, sha256, ErrorCtor);
				} catch (error) {
					throw asWriteError(error);
				}
				refs.push(image.ref);
			}
			return refs;
		},
		async saveFile(input) {
			const sha256 = createHash('sha256').update(input.data).digest('hex');
			const name = fileLeafName(input.name);
			const ref = { attachmentId: `sha256:${sha256}`, name, bytes: input.data.byteLength };
			try {
				await publishBytes(root, boundary, fileObjectPathFor(sha256), input.data, sha256, ErrorCtor);
				await publishAlias(root, boundary, fileObjectPathFor(sha256), filePathFor(sha256, name), sha256, ErrorCtor);
			} catch (error) {
				throw asWriteError(error);
			}
			return ref;
		},
		async saveFileStream(input) {
			const name = fileLeafName(input.name);
			let stored;
			try {
				stored = await publishStream(root, boundary, fileObjectPathFor, input.data, input.signal, ErrorCtor);
				await publishAlias(root, boundary, fileObjectPathFor(stored.sha256), filePathFor(stored.sha256, name), stored.sha256, ErrorCtor);
			} catch (error) {
				if (input.signal?.aborted === true) throw error;
				throw asWriteError(error);
			}
			return { attachmentId: `sha256:${stored.sha256}`, name, bytes: stored.bytes };
		}
	};

	for (const method of WRAPPED_METHODS) {
		originals[method] = store[method];
		const replacement = replacements[method];
		replacement[MARK] = true;
		store[method] = replacement;
	}
	logger?.info?.('dsh-termux-shell: Android-safe attachment publication active; uploads and read_image storage no longer require hard links or system-directory fsync');
	return () => {
		for (const method of WRAPPED_METHODS) {
			if (store[method] === replacements[method]) store[method] = originals[method];
		}
	};
}
