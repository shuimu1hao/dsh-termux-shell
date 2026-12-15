/**
 * Termux/Android compatibility for the Web sidebar terminal.
 *
 * `@deepseek-ai/dsh-subprocess-local` builds the terminal readiness, activity
 * and teardown inspector with `createProcessInspector()` when a PTY is
 * spawned. That factory only knows `linux`, `darwin` and `win32`, so on
 * Android (`process.platform === 'android'`) it throws
 *
 *   subprocess-local: terminal inspection is unsupported on platform android
 *
 * before node-pty is reached. The sidebar's **New terminal** then fails with
 * that message on every attempt, because every open goes through
 * `spawnTerminal`.
 *
 * Android's `/proc` is the Linux one, and the shipped `LinuxProcessInspector`
 * works unchanged there (`/proc/<pid>/stat`, `/proc/<pid>/fd/0`, `kill(-pgid)`
 * are all permitted for same-UID processes). The local provider exposes a
 * documented injection point for exactly this, `terminalInspector`; this module
 * installs the Linux inspector through it on Android only. dsh itself is not
 * modified, and nothing changes on other platforms.
 *
 * The factory lives in a bundled, hash-named chunk (`lib/runner-launch-*.js`)
 * and is only reachable from the installed dsh tree, so the module is located
 * from the running CLI entry (`process.argv[1]`) rather than from this
 * package's own `node_modules`. Every step feature-detects: when the chunk or
 * the injection point is missing, the plugin logs nothing, leaves the service
 * untouched, and the terminal keeps its original (broken) behaviour.
 *
 * @module dsh-termux-shell/terminal-compat
 */
import { existsSync, readdirSync, statSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

const PACKAGE = '@deepseek-ai/dsh-subprocess-local';
const CHUNK_PATTERN = /^runner-launch-.*\.js$/;
const INSPECTOR_MARKER = 'terminal inspection is unsupported on platform';

/** Memoized factory import; one process installs at most one inspector. */
let cachedFactory;

/** Whether one module export is `createProcessInspector`, by name or by its distinctive error text. */
function isInspectorFactory(value) {
	if (typeof value !== 'function') return false;
	if (value.name === 'createProcessInspector') return true;
	try {
		return Function.prototype.toString.call(value).includes(INSPECTOR_MARKER);
	} catch (_unreadableSource) {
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

/** Resolve the installed `@deepseek-ai/dsh-subprocess-local` package directory. */
function locatePackageDir() {
	const override = process.env.DSH_SUBPROCESS_LOCAL_DIR;
	if (typeof override === 'string' && override !== '' && existsSync(join(override, 'package.json'))) return override;

	for (const anchor of [process.argv[1], import.meta.url]) {
		try {
			return dirname(createRequire(anchor).resolve(`${PACKAGE}/package.json`));
		} catch (_unresolvableFromAnchor) {
			// Try the next anchor.
		}
	}

	const marker = `${sep}node_modules${sep}@deepseek-ai${sep}`;
	const entry = process.argv[1];
	if (typeof entry === 'string' && entry !== '') {
		const at = entry.lastIndexOf(marker);
		if (at !== -1) {
			const candidate = join(entry.slice(0, at + marker.length), ...PACKAGE.split('/'));
			if (existsSync(candidate)) return candidate;
		}
	}

	for (const nodeModules of [...nodeModulesAncestors(process.argv[1]), ...nodeModulesAncestors(process.cwd()), ...homeInstallAncestors()]) {
		const candidate = join(nodeModules, ...PACKAGE.split('/'));
		if (existsSync(join(candidate, 'package.json'))) return candidate;
	}
	throw new Error(`dsh-termux-shell: cannot locate ${PACKAGE} from ${String(entry)}`);
}

/**
 * Import `createProcessInspector` from the installed subprocess-local build.
 *
 * The chunk is ESM with mangled export names (`createProcessInspector as D`),
 * so the factory is matched by function name/body rather than by export key.
 *
 * @returns {(platform: NodeJS.Platform, arch: NodeJS.Architecture) => object} the factory
 */
export function loadCreateProcessInspector() {
	if (cachedFactory !== undefined) return cachedFactory;
	const libDir = join(locatePackageDir(), 'lib');
	const chunks = readdirSync(libDir).filter((file) => CHUNK_PATTERN.test(file));
	const require = createRequire(import.meta.url);
	const failures = [];
	for (const chunk of chunks) {
		try {
			const namespace = require(join(libDir, chunk));
			const factory = Object.values(namespace).find(isInspectorFactory);
			if (factory !== undefined) {
				cachedFactory = factory;
				return factory;
			}
			failures.push(`${chunk}: no inspector export`);
		} catch (error) {
			failures.push(`${chunk}: ${error?.message ?? String(error)}`);
		}
	}
	throw new Error(`dsh-termux-shell: cannot load createProcessInspector (${failures.join('; ') || 'no runner chunk'})`);
}

/**
 * Install the Linux process inspector on a local subprocess provider running on
 * Android, so the Web sidebar terminal can allocate a PTY.
 *
 * @param {object} subprocess the mounted `ctx.subprocess` service
 * @param {{
 *   platform?: NodeJS.Platform,
 *   arch?: string,
 *   createInspector?: Function,
 *   logger?: { warn?: (message: string, meta?: unknown) => void }
 * }} [options] test/install overrides
 * @returns {() => void} idempotent uninstall that restores the previous value
 */
export function installAndroidTerminalInspector(subprocess, options = {}) {
	const platform = options.platform ?? process.platform;
	if (platform !== 'android') return () => {};
	if (subprocess === null || typeof subprocess !== 'object') return () => {};
	if (typeof subprocess.spawnTerminal !== 'function') return () => {};
	// Only the local provider declares this seam; a remote provider must stay untouched.
	if (!Object.hasOwn(subprocess, 'terminalInspector') && !('terminalInspector' in subprocess)) return () => {};
	if (subprocess.terminalInspector !== undefined) return () => {};

	let inspector;
	try {
		const createInspector = options.createInspector ?? loadCreateProcessInspector();
		inspector = createInspector('linux', options.arch ?? process.arch);
	} catch (error) {
		options.logger?.warn?.(
			'dsh-termux-shell: the Web sidebar terminal stays unavailable because the Android process inspector could not be installed',
			{ error }
		);
		return () => {};
	}
	subprocess.terminalInspector = inspector;
	return () => {
		if (subprocess.terminalInspector === inspector) subprocess.terminalInspector = undefined;
	};
}