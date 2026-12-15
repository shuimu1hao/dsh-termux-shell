import assert from 'node:assert/strict';
import { test } from 'node:test';
import { installAndroidTerminalInspector, loadCreateProcessInspector } from '../lib/terminal-compat.js';

/** Minimal stand-in for `LocalSubprocessRuntime`, which declares the injection seam. */
function fakeSubprocess() {
	const calls = [];
	return {
		calls,
		terminalInspector: undefined,
		async spawnTerminal(spec) {
			calls.push(spec);
			if (this.terminalInspector === undefined) {
				throw new Error('subprocess-local: terminal inspection is unsupported on platform android');
			}
			return { spec };
		}
	};
}

const fakeFactory = (platform, arch) => ({ platform, arch, foregroundPgid: () => undefined });

test('installs the Linux inspector on Android', () => {
	const subprocess = fakeSubprocess();
	const uninstall = installAndroidTerminalInspector(subprocess, { platform: 'android', createInspector: fakeFactory });

	assert.deepEqual(subprocess.terminalInspector.platform, 'linux');
	assert.deepEqual(subprocess.terminalInspector.arch, process.arch);

	uninstall();
	assert.equal(subprocess.terminalInspector, undefined);
});

test('leaves other platforms untouched', () => {
	const subprocess = fakeSubprocess();
	const uninstall = installAndroidTerminalInspector(subprocess, { platform: 'linux', createInspector: fakeFactory });

	assert.equal(subprocess.terminalInspector, undefined);
	assert.equal(typeof uninstall, 'function');
});

test('keeps an inspector another owner already installed', () => {
	const existing = { already: true };
	const subprocess = { ...fakeSubprocess(), terminalInspector: existing };
	const uninstall = installAndroidTerminalInspector(subprocess, { platform: 'android', createInspector: fakeFactory });

	assert.equal(subprocess.terminalInspector, existing);
	uninstall();
	assert.equal(subprocess.terminalInspector, existing);
});

test('does not invent the seam on a provider that does not declare it', () => {
	const remote = { spawnTerminal: async () => ({}) };
	installAndroidTerminalInspector(remote, { platform: 'android', createInspector: fakeFactory });

	assert.equal('terminalInspector' in remote, false);
});

test('a missing factory warns and leaves the provider usable', () => {
	const subprocess = fakeSubprocess();
	const warnings = [];
	const uninstall = installAndroidTerminalInspector(subprocess, {
		platform: 'android',
		createInspector: () => {
			throw new Error('chunk missing');
		},
		logger: { warn: (message) => warnings.push(message) }
	});

	assert.equal(subprocess.terminalInspector, undefined);
	assert.equal(warnings.length, 1);
	assert.match(warnings[0], /sidebar terminal stays unavailable/);
	uninstall();
});

test('loadCreateProcessInspector finds the bundled factory in the installed dsh tree', () => {
	// The factory is loaded from the CLI entry's install tree; skip where the
	// checkout is absent (this test runs in the plugin repository, not only on
	// a developer machine with the same layout).
	let factory;
	try {
		factory = loadCreateProcessInspector();
	} catch (error) {
		assert.match(error.message, /cannot locate @deepseek-ai\/dsh-subprocess-local|cannot load createProcessInspector/);
		return;
	}
	assert.equal(typeof factory, 'function');
	const inspector = factory('linux', process.arch);
	assert.equal(typeof inspector.foregroundPgid, 'function');
	assert.equal(typeof inspector.isStdinWaiting, 'function');
	assert.equal(typeof inspector.snapshot, 'function');
});