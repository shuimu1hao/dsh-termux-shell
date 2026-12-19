/**
 * Termux/Android image-pipeline compatibility (sharp WebAssembly fallback).
 *
 * Every dsh image operation — the `read_image` tool, Web GUI image uploads,
 * normalization/downscaling and request-time image variants — decodes through
 * `sharp` (`@deepseek-ai/dsh-attachment-local` loads it lazily). sharp ships
 * native bindings for linux/darwin/win32 only; on Termux
 * (`process.platform === 'android'`, bionic libc) there is no
 * `@img/sharp-android-arm64` binding, so every image read/upload fails with
 *
 *   Could not load the "sharp" module using the android-arm64 runtime
 *
 * sharp's own loader has a documented last-resort fallback:
 * `require('@img/sharp-wasm32/sharp.node')`, a pure WebAssembly build that runs
 * on any platform Node supports. The dsh install tree does not include it.
 *
 * This module bundles `@img/sharp-wasm32` in the plugin's own `node_modules`
 * and installs a narrowly scoped `Module._resolveFilename` redirect: requests
 * for `@img/sharp-wasm32/*` (and `@img/sharp-libvips-wasm32/*`, used by older
 * sharp releases) that the host tree cannot resolve are answered from the
 * plugin's copy. The host's own sharp JavaScript stays authoritative — nothing
 * in the dsh installation is read-modified, and the redirect is removed on
 * unload. When the host tree later installs the wasm package itself, native
 * resolution wins and the redirect stays out of the way.
 *
 * Every step feature-detects: off Android, when sharp already loads, when the
 * host sharp cannot be located, or when the plugin's wasm dependency is
 * missing, the module logs at most one warning and leaves the process
 * untouched.
 *
 * @module dsh-termux-shell/image-compat
 */
import Module, { createRequire } from 'node:module';
import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

/** Package specifiers whose failed host resolution the redirect answers. */
const REDIRECT_PREFIXES = ['@img/sharp-wasm32', '@img/sharp-libvips-wasm32'];

/** Whether a resolution failure means "not installed here" rather than a real error. */
function isMissingModule(error) {
	return error?.code === 'MODULE_NOT_FOUND' || error?.code === 'ERR_PACKAGE_PATH_NOT_EXPORTED';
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

/** Whether one directory holds a package manifest named `sharp`. */
function isSharpDir(candidate) {
	try {
		const manifest = JSON.parse(readFileSync(join(candidate, 'package.json'), 'utf8'));
		return manifest.name === 'sharp';
	} catch (_unreadableManifest) {
		return false;
	}
}

/** Walk up from a resolved sharp entry file to the package directory owning it. */
function sharpDirFromEntry(entryFile) {
	let current = dirname(entryFile);
	for (;;) {
		if (isSharpDir(current)) return current;
		const parent = dirname(current);
		if (parent === current) return undefined;
		current = parent;
	}
}

/**
 * Resolve the installed `sharp` package directory the dsh host loads from.
 * Mirrors the terminal-compat locator: env override, Node resolution from the
 * running entry, then ancestor `node_modules` scans.
 */
export function locateHostSharp() {
	const override = process.env.DSH_SHARP_DIR;
	if (typeof override === 'string' && override !== '' && isSharpDir(override)) return override;

	for (const anchor of [process.argv[1], import.meta.url]) {
		try {
			const dir = sharpDirFromEntry(createRequire(anchor).resolve('sharp'));
			if (dir !== undefined) return dir;
		} catch (_unresolvableFromAnchor) {
			// Try the next anchor.
		}
	}

	for (const nodeModules of [...nodeModulesAncestors(process.argv[1]), ...nodeModulesAncestors(process.cwd()), ...homeInstallAncestors()]) {
		const candidate = join(nodeModules, 'sharp');
		if (isSharpDir(candidate)) return candidate;
	}
	throw new Error('dsh-termux-shell: cannot locate the host sharp package');
}

/**
 * Install the `Module._resolveFilename` redirect that answers unresolvable
 * `@img/sharp-wasm32/*` requests from the plugin's own copy.
 *
 * @param {{ resolve: (specifier: string) => string }} wasmRequire a require
 *   anchored in the plugin directory, owning the bundled wasm package
 * @param {{ _resolveFilename: Function }} [moduleRef] the Module object to patch
 * @returns {() => void} idempotent uninstall that restores the previous resolver
 */
export function installWasmRedirect(wasmRequire, moduleRef = Module) {
	const original = moduleRef._resolveFilename;
	if (typeof original !== 'function') return () => {};
	if (original.__termuxSharpWasmRedirect === true) return () => {};

	const patched = function resolveFilenameWithWasmFallback(request, parent, isMain, options) {
		if (typeof request === 'string' && REDIRECT_PREFIXES.some((prefix) => request === prefix || request.startsWith(`${prefix}/`))) {
			try {
				return original.call(this, request, parent, isMain, options);
			} catch (error) {
				if (!isMissingModule(error)) throw error;
				return wasmRequire.resolve(request);
			}
		}
		return original.call(this, request, parent, isMain, options);
	};
	patched.__termuxSharpWasmRedirect = true;
	moduleRef._resolveFilename = patched;
	return () => {
		if (moduleRef._resolveFilename === patched) moduleRef._resolveFilename = original;
	};
}

/** The `major.minor` portion of a semver string, for the advisory version check. */
function majorMinor(version) {
	const [major, minor] = String(version).split('.');
	return `${major}.${minor}`;
}

/**
 * Make the host's sharp loadable on Android by supplying the WebAssembly
 * binding sharp's own loader falls back to.
 *
 * @param {{
 *   platform?: NodeJS.Platform,
 *   sharpDir?: string,
 *   loadSharp?: () => unknown,
 *   wasmRequire?: { resolve: (specifier: string) => string },
 *   moduleRef?: { _resolveFilename: Function },
 *   logger?: { warn?: (message: string, meta?: unknown) => void, info?: (message: string, meta?: unknown) => void }
 * }} [options] test/install overrides
 * @returns {() => void} idempotent uninstall that removes the redirect
 */
export function installSharpWasmFallback(options = {}) {
	const platform = options.platform ?? process.platform;
	if (platform !== 'android') return () => {};
	const logger = options.logger;
	const moduleRef = options.moduleRef ?? Module;

	let sharpDir;
	try {
		sharpDir = options.sharpDir ?? locateHostSharp();
	} catch (error) {
		logger?.warn?.('dsh-termux-shell: image support stays unavailable because the host sharp package could not be located', { error });
		return () => {};
	}

	const hostRequire = createRequire(join(sharpDir, 'package.json'));
	const loadSharp = options.loadSharp ?? (() => hostRequire('sharp'));
	try {
		loadSharp();
		return () => {}; // sharp already loads; nothing to repair.
	} catch (_sharpBroken) {
		// Expected on Android without a binding; continue to the wasm fallback.
	}

	const wasmRequire = options.wasmRequire ?? createRequire(import.meta.url);
	try {
		wasmRequire.resolve('@img/sharp-wasm32/sharp.node');
	} catch (error) {
		logger?.warn?.(
			'dsh-termux-shell: image reads/uploads stay unavailable because @img/sharp-wasm32 is not installed in the plugin directory; ' +
			'run `npm install --omit=dev --legacy-peer-deps` in the dsh-termux-shell plugin directory, then reload the plugin',
			{ error }
		);
		return () => {};
	}

	// Advisory only: sharp's own libvips version check stays authoritative.
	try {
		const hostVersion = JSON.parse(readFileSync(join(sharpDir, 'package.json'), 'utf8')).version;
		const wasmDir = dirname(wasmRequire.resolve('@img/sharp-wasm32/sharp.node'));
		const wasmVersion = JSON.parse(readFileSync(join(wasmDir, 'package.json'), 'utf8')).version;
		if (majorMinor(hostVersion) !== majorMinor(wasmVersion)) {
			logger?.warn?.(
				`dsh-termux-shell: sharp ${hostVersion} and the bundled @img/sharp-wasm32 ${wasmVersion} differ in major.minor; ` +
				'if image operations fail, install the wasm package version matching the host sharp',
				{ hostVersion, wasmVersion }
			);
		}
	} catch (_unreadableVersions) {
		// The version advisory is best-effort.
	}

	const uninstall = installWasmRedirect(wasmRequire, moduleRef);
	try {
		const sharp = loadSharp();
		if (typeof sharp !== 'function') throw new Error('the loaded sharp export is not callable');
	} catch (error) {
		uninstall();
		logger?.warn?.('dsh-termux-shell: the sharp WebAssembly fallback was installed but sharp still fails to load; image reads/uploads stay unavailable', { error });
		return () => {};
	}
	logger?.info?.('dsh-termux-shell: sharp WebAssembly fallback active; image reads and uploads are available on this Android device');
	return uninstall;
}
