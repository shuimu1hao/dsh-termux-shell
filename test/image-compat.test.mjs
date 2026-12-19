import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtempSync, rmSync, writeFileSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { installSharpWasmFallback, installWasmRedirect } from '../lib/image-compat.js';

/** A Module stand-in whose resolver only knows a fixed set of specifiers. */
function fakeModule(known = {}) {
	const calls = [];
	return {
		calls,
		_resolveFilename(request, parent, isMain, options) {
			calls.push({ request, parent, isMain, options });
			if (Object.hasOwn(known, request)) return known[request];
			const error = new Error(`Cannot find module '${request}'`);
			error.code = 'MODULE_NOT_FOUND';
			throw error;
		}
	};
}

/** A plugin-side require stand-in owning the wasm package. */
function fakeWasmRequire(map) {
	return {
		resolve(specifier) {
			if (Object.hasOwn(map, specifier)) return map[specifier];
			const error = new Error(`Cannot find module '${specifier}'`);
			error.code = 'MODULE_NOT_FOUND';
			throw error;
		}
	};
}

const WASM_MAP = {
	'@img/sharp-wasm32/sharp.node': '/plugin/node_modules/@img/sharp-wasm32/index.cjs',
	'@img/sharp-wasm32/package': '/plugin/node_modules/@img/sharp-wasm32/package.json'
};

test('redirect answers unresolvable wasm requests from the plugin copy', () => {
	const moduleRef = fakeModule();
	const uninstall = installWasmRedirect(fakeWasmRequire(WASM_MAP), moduleRef);

	assert.equal(
		moduleRef._resolveFilename('@img/sharp-wasm32/sharp.node', undefined, false, undefined),
		'/plugin/node_modules/@img/sharp-wasm32/index.cjs'
	);
	uninstall();
});

test('redirect keeps host-installed wasm packages authoritative', () => {
	const moduleRef = fakeModule({ '@img/sharp-wasm32/sharp.node': '/host/node_modules/@img/sharp-wasm32/index.cjs' });
	const uninstall = installWasmRedirect(fakeWasmRequire(WASM_MAP), moduleRef);

	assert.equal(
		moduleRef._resolveFilename('@img/sharp-wasm32/sharp.node', undefined, false, undefined),
		'/host/node_modules/@img/sharp-wasm32/index.cjs'
	);
	uninstall();
});

test('redirect passes unrelated specifiers through untouched', () => {
	const moduleRef = fakeModule({ sharp: '/host/node_modules/sharp/dist/index.cjs' });
	const uninstall = installWasmRedirect(fakeWasmRequire(WASM_MAP), moduleRef);

	assert.equal(moduleRef._resolveFilename('sharp', undefined, false, undefined), '/host/node_modules/sharp/dist/index.cjs');
	assert.throws(() => moduleRef._resolveFilename('some-other-package', undefined, false, undefined), { code: 'MODULE_NOT_FOUND' });
	uninstall();
});

test('redirect rethrows non-missing-module resolution errors', () => {
	const moduleRef = {
		_resolveFilename() {
			const error = new Error('permission denied');
			error.code = 'EACCES';
			throw error;
		}
	};
	const uninstall = installWasmRedirect(fakeWasmRequire(WASM_MAP), moduleRef);

	assert.throws(() => moduleRef._resolveFilename('@img/sharp-wasm32/sharp.node', undefined, false, undefined), { code: 'EACCES' });
	uninstall();
});

test('redirect uninstall restores the original resolver and is idempotent', () => {
	const moduleRef = fakeModule();
	const original = moduleRef._resolveFilename;
	const uninstall = installWasmRedirect(fakeWasmRequire(WASM_MAP), moduleRef);

	assert.notEqual(moduleRef._resolveFilename, original);
	uninstall();
	uninstall();
	assert.equal(moduleRef._resolveFilename, original);
});

test('a second redirect does not stack on an installed one', () => {
	const moduleRef = fakeModule();
	const first = installWasmRedirect(fakeWasmRequire(WASM_MAP), moduleRef);
	const installed = moduleRef._resolveFilename;
	const second = installWasmRedirect(fakeWasmRequire(WASM_MAP), moduleRef);

	assert.equal(moduleRef._resolveFilename, installed);
	second();
	assert.equal(moduleRef._resolveFilename, installed);
	first();
});

/** A sharp package fixture directory with a chosen version. */
function sharpFixture(version) {
	const dir = mkdtempSync(join(tmpdir(), 'dsh-termux-image-compat-'));
	writeFileSync(join(dir, 'package.json'), JSON.stringify({ name: 'sharp', version }));
	return dir;
}

/** A wasm package fixture directory with a chosen version. */
function wasmFixture(version) {
	const dir = mkdtempSync(join(tmpdir(), 'dsh-termux-wasm-'));
	mkdirSync(join(dir, 'node_modules', '@img', 'sharp-wasm32'), { recursive: true });
	const pkgDir = join(dir, 'node_modules', '@img', 'sharp-wasm32');
	writeFileSync(join(pkgDir, 'package.json'), JSON.stringify({ name: '@img/sharp-wasm32', version }));
	writeFileSync(join(pkgDir, 'index.cjs'), 'module.exports = {};');
	return { dir, pkgDir };
}

/** loadSharp stub: broken until the redirect is installed on the fake Module. */
function brokenUntilRedirect(moduleRef) {
	const calls = [];
	return {
		calls,
		load() {
			calls.push(moduleRef._resolveFilename.__termuxSharpWasmRedirect === true);
			if (moduleRef._resolveFilename.__termuxSharpWasmRedirect === true) return function sharp() {};
			throw new Error('Could not load the "sharp" module using the android-arm64 runtime');
		}
	};
}

test('installs the fallback when the host sharp is broken on Android', () => {
	const sharpDir = sharpFixture('0.35.5');
	const { pkgDir } = wasmFixture('0.35.5');
	const moduleRef = fakeModule();
	const sharp = brokenUntilRedirect(moduleRef);
	const warnings = [];
	try {
		const uninstall = installSharpWasmFallback({
			platform: 'android',
			sharpDir,
			loadSharp: sharp.load,
			wasmRequire: fakeWasmRequire({ '@img/sharp-wasm32/sharp.node': join(pkgDir, 'index.cjs') }),
			moduleRef,
			logger: { warn: (message) => warnings.push(message) }
		});

		assert.equal(moduleRef._resolveFilename.__termuxSharpWasmRedirect, true);
		assert.deepEqual(sharp.calls, [false, true]);
		assert.deepEqual(warnings, []);
		uninstall();
		assert.equal(moduleRef._resolveFilename.__termuxSharpWasmRedirect, undefined);
	} finally {
		rmSync(sharpDir, { recursive: true, force: true });
		rmSync(join(pkgDir, '..', '..', '..'), { recursive: true, force: true });
	}
});

test('leaves other platforms untouched', () => {
	const moduleRef = fakeModule();
	const original = moduleRef._resolveFilename;
	const uninstall = installSharpWasmFallback({ platform: 'linux', moduleRef });

	assert.equal(moduleRef._resolveFilename, original);
	uninstall();
});

test('does nothing when the host sharp already loads', () => {
	const sharpDir = sharpFixture('0.35.5');
	const moduleRef = fakeModule();
	const original = moduleRef._resolveFilename;
	try {
		const uninstall = installSharpWasmFallback({
			platform: 'android',
			sharpDir,
			loadSharp: () => function sharp() {},
			moduleRef
		});
		assert.equal(moduleRef._resolveFilename, original);
		uninstall();
	} finally {
		rmSync(sharpDir, { recursive: true, force: true });
	}
});

test('warns and stays untouched when the wasm dependency is missing', () => {
	const sharpDir = sharpFixture('0.35.5');
	const moduleRef = fakeModule();
	const original = moduleRef._resolveFilename;
	const warnings = [];
	try {
		const uninstall = installSharpWasmFallback({
			platform: 'android',
			sharpDir,
			loadSharp: () => { throw new Error('Could not load the "sharp" module using the android-arm64 runtime'); },
			wasmRequire: fakeWasmRequire({}),
			moduleRef,
			logger: { warn: (message) => warnings.push(message) }
		});
		assert.equal(moduleRef._resolveFilename, original);
		assert.equal(warnings.length, 1);
		assert.match(warnings[0], /@img\/sharp-wasm32/);
		uninstall();
	} finally {
		rmSync(sharpDir, { recursive: true, force: true });
	}
});

test('removes the redirect again when sharp still fails after installation', () => {
	const sharpDir = sharpFixture('0.35.5');
	const { pkgDir } = wasmFixture('0.35.5');
	const moduleRef = fakeModule();
	const original = moduleRef._resolveFilename;
	const warnings = [];
	try {
		const uninstall = installSharpWasmFallback({
			platform: 'android',
			sharpDir,
			loadSharp: () => { throw new Error('Could not load the "sharp" module using the android-arm64 runtime'); },
			wasmRequire: fakeWasmRequire({ '@img/sharp-wasm32/sharp.node': join(pkgDir, 'index.cjs') }),
			moduleRef,
			logger: { warn: (message) => warnings.push(message) }
		});
		assert.equal(moduleRef._resolveFilename, original);
		assert.equal(warnings.length, 1);
		assert.match(warnings[0], /still fails to load/);
		uninstall();
	} finally {
		rmSync(sharpDir, { recursive: true, force: true });
		rmSync(join(pkgDir, '..', '..', '..'), { recursive: true, force: true });
	}
});

test('warns about a major.minor version mismatch but still installs', () => {
	const sharpDir = sharpFixture('0.36.0');
	const { pkgDir } = wasmFixture('0.35.5');
	const moduleRef = fakeModule();
	const sharp = brokenUntilRedirect(moduleRef);
	const warnings = [];
	try {
		const uninstall = installSharpWasmFallback({
			platform: 'android',
			sharpDir,
			loadSharp: sharp.load,
			wasmRequire: fakeWasmRequire({ '@img/sharp-wasm32/sharp.node': join(pkgDir, 'index.cjs') }),
			moduleRef,
			logger: { warn: (message) => warnings.push(message) }
		});
		assert.equal(moduleRef._resolveFilename.__termuxSharpWasmRedirect, true);
		assert.equal(warnings.length, 1);
		assert.match(warnings[0], /major\.minor/);
		uninstall();
	} finally {
		rmSync(sharpDir, { recursive: true, force: true });
		rmSync(join(pkgDir, '..', '..', '..'), { recursive: true, force: true });
	}
});
