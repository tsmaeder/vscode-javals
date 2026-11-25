/**
 * Copyright 2026 by Anysphere Inc.
 * Licensed under the MIT License.
 *
 * Author: Thomas Mäder, Castle Ridge Software
 *
 * SPDX-License-Identifier: MIT
 */
import { ChildProcess, execFile, spawn } from 'child_process';
import * as net from 'net';
import { promisify } from 'util';
import * as vscode from 'vscode';

const execFileAsync = promisify(execFile);

const INDEX_SERVER_MAIN = 'ch.castleridge.javals.indexing.cli.IndexServerMain';
const DEFAULT_BIND = '127.0.0.1:9741';
const DEFAULT_ROLES = ['maven', 'jdk'];
const HANDSHAKE_TIMEOUT_MS = 15_000;
const PROBE_TIMEOUT_MS = 500;

export interface IndexServerPreference {
	id: string;
	bind?: string;
	roles?: string[];
}

export interface InitializationIndexServer {
	id: string;
	endpoint: string;
	roles: string[];
}

export interface ResolvedIndexServer {
	id: string;
	endpoint: string;
	roles: string[];
	/** Present when this extension session spawned the process (used as a PID hint on Stop). */
	child?: ChildProcess;
}

export interface EnsureIndexServersOptions {
	javaExe: string;
	jarPath: string;
	jarDir: string;
	jvmFlags: string[];
	userJvmArgs: string[];
	servers: IndexServerPreference[];
	outputChannel?: vscode.OutputChannel;
}

export function readIndexServerPreferences(
	config: vscode.WorkspaceConfiguration,
): IndexServerPreference[] {
	const raw = config.get<IndexServerPreference[]>('indexServers', [
		{ id: 'deps', bind: DEFAULT_BIND, roles: [...DEFAULT_ROLES] },
	]);
	if (!Array.isArray(raw)) {
		return [];
	}
	return raw
		.filter((entry): entry is IndexServerPreference =>
			!!entry && typeof entry === 'object' && typeof entry.id === 'string' && entry.id.trim().length > 0)
		.map((entry) => ({
			id: entry.id.trim(),
			bind: typeof entry.bind === 'string' && entry.bind.trim() ? entry.bind.trim() : DEFAULT_BIND,
			roles: normalizeRoles(entry.roles),
		}));
}

export function toInitializationIndexServers(
	resolved: ResolvedIndexServer[],
): InitializationIndexServer[] {
	return resolved.map((server) => ({
		id: server.id,
		endpoint: server.endpoint,
		roles: [...server.roles],
	}));
}

/**
 * Probe configured non-ephemeral binds and return reachable servers (no spawn).
 * Used on LS start to reattach to processes that outlived the IDE.
 */
export async function probeConfiguredIndexServers(
	servers: IndexServerPreference[],
	outputChannel?: vscode.OutputChannel,
): Promise<ResolvedIndexServer[]> {
	const resolved: ResolvedIndexServer[] = [];
	for (const entry of servers) {
		const bind = entry.bind ?? DEFAULT_BIND;
		const parsed = parseBind(bind);
		if (!parsed || parsed.port === 0) {
			continue;
		}
		const reachable = await probeIndexServer(parsed.host, parsed.port);
		if (!reachable) {
			continue;
		}
		const endpoint = `${parsed.host}:${parsed.port}`;
		outputChannel?.appendLine(
			`[javals] index server id=${entry.id} already running at ${endpoint}`,
		);
		resolved.push({
			id: entry.id,
			endpoint,
			roles: normalizeRoles(entry.roles),
		});
	}
	return resolved;
}

/**
 * For each preference: reuse a reachable bind, otherwise spawn IndexServerMain.
 */
export async function ensureIndexServers(
	options: EnsureIndexServersOptions,
): Promise<ResolvedIndexServer[]> {
	const { outputChannel } = options;
	const resolved: ResolvedIndexServer[] = [];

	for (const entry of options.servers) {
		const bind = entry.bind ?? DEFAULT_BIND;
		const parsed = parseBind(bind);
		if (!parsed) {
			throw new Error(`Invalid index server bind for id=${entry.id}: ${bind}`);
		}

		if (parsed.port !== 0) {
			const reachable = await probeIndexServer(parsed.host, parsed.port);
			if (reachable) {
				const endpoint = `${parsed.host}:${parsed.port}`;
				outputChannel?.appendLine(
					`[javals] index server id=${entry.id} already running at ${endpoint}`,
				);
				resolved.push({
					id: entry.id,
					endpoint,
					roles: normalizeRoles(entry.roles),
				});
				continue;
			}
		}

		const spawned = await spawnIndexServer(entry, bind, options);
		resolved.push(spawned);
	}

	return resolved;
}

/**
 * Stop index-server JVMs for the given endpoints.
 * Prefer the in-session child PID when known; otherwise resolve the listener PID
 * from the bound port so reattached / orphaned processes can still be killed.
 */
export async function stopIndexServers(
	servers: ResolvedIndexServer[],
	outputChannel?: vscode.OutputChannel,
): Promise<void> {
	for (const server of servers) {
		await stopOneIndexServer(server, outputChannel);
	}
}

async function stopOneIndexServer(
	server: ResolvedIndexServer,
	outputChannel?: vscode.OutputChannel,
): Promise<void> {
	const pids = new Set<number>();
	const childPid = server.child?.pid;
	if (typeof childPid === 'number' && childPid > 0) {
		pids.add(childPid);
	}

	const parsed = parseBind(server.endpoint);
	if (parsed && parsed.port > 0) {
		const listenerPid = await findListenerPid(parsed.host, parsed.port);
		if (listenerPid !== undefined) {
			pids.add(listenerPid);
		}
	}

	if (pids.size === 0) {
		outputChannel?.appendLine(
			`[javals] index server id=${server.id} at ${server.endpoint} has no process to stop`,
		);
		return;
	}

	for (const pid of pids) {
		try {
			await killProcessTree(pid, /*asGroup*/ pid === childPid && !!server.child);
			outputChannel?.appendLine(
				`[javals] stopped index server id=${server.id} endpoint=${server.endpoint} pid=${pid}`,
			);
		} catch (err) {
			const message = err instanceof Error ? err.message : String(err);
			outputChannel?.appendLine(
				`[javals] failed to stop index server id=${server.id} pid=${pid}: ${message}`,
			);
		}
	}
}

/**
 * Resolve the PID listening on host:port (best-effort; host is matched when present).
 */
export async function findListenerPid(host: string, port: number): Promise<number | undefined> {
	if (process.platform === 'win32') {
		try {
			const { stdout } = await execFileAsync('netstat', ['-ano', '-p', 'TCP'], {
				windowsHide: true,
				encoding: 'utf8',
			});
			const suffix = `:${port}`;
			for (const line of stdout.split(/\r?\n/)) {
				if (!/\bLISTENING\b/i.test(line)) {
					continue;
				}
				const parts = line.trim().split(/\s+/);
				if (parts.length < 5) {
					continue;
				}
				const local = parts[1];
				const pidText = parts[parts.length - 1];
				if (!local.endsWith(suffix)) {
					continue;
				}
				if (host && host !== '0.0.0.0' && host !== '::' && host !== '*') {
					const localHost = local.slice(0, local.length - suffix.length);
					const normalizedLocal = localHost.replace(/^\[|\]$/g, '');
					if (normalizedLocal !== host && normalizedLocal !== '0.0.0.0' && normalizedLocal !== '::') {
						continue;
					}
				}
				const pid = Number(pidText);
				if (Number.isInteger(pid) && pid > 0) {
					return pid;
				}
			}
		} catch {
			// netstat unavailable or failed.
		}
		return undefined;
	}

	try {
		const { stdout } = await execFileAsync(
			'lsof',
			['-nP', `-iTCP:${port}`, '-sTCP:LISTEN', '-t'],
			{ encoding: 'utf8' },
		);
		for (const token of stdout.trim().split(/\s+/)) {
			const pid = Number(token);
			if (Number.isInteger(pid) && pid > 0) {
				return pid;
			}
		}
	} catch {
		// lsof missing or nothing listening.
	}
	return undefined;
}

async function killProcessTree(pid: number, asGroup: boolean): Promise<void> {
	if (process.platform === 'win32') {
		await execFileAsync('taskkill', ['/PID', String(pid), '/T', '/F'], {
			windowsHide: true,
			encoding: 'utf8',
		});
		return;
	}

	if (asGroup) {
		try {
			process.kill(-pid, 'SIGTERM');
			return;
		} catch {
			// Not a process-group leader; fall through to a direct kill.
		}
	}
	process.kill(pid, 'SIGTERM');
}

export function parseBind(bind: string): { host: string; port: number } | undefined {
	const colon = bind.lastIndexOf(':');
	if (colon < 0) {
		return undefined;
	}
	const host = bind.slice(0, colon).trim() || '127.0.0.1';
	const portText = bind.slice(colon + 1).trim();
	const port = Number(portText);
	if (!Number.isInteger(port) || port < 0 || port > 65535) {
		return undefined;
	}
	return { host, port };
}

export function probeIndexServer(host: string, port: number, timeoutMs = PROBE_TIMEOUT_MS): Promise<boolean> {
	return new Promise((resolve) => {
		const socket = net.connect({ host, port });
		let settled = false;

		const finish = (ok: boolean) => {
			if (settled) {
				return;
			}
			settled = true;
			socket.removeAllListeners();
			socket.destroy();
			resolve(ok);
		};

		socket.setTimeout(timeoutMs);
		socket.once('connect', () => finish(true));
		socket.once('timeout', () => finish(false));
		socket.once('error', () => finish(false));
	});
}

async function spawnIndexServer(
	entry: IndexServerPreference,
	bind: string,
	options: EnsureIndexServersOptions,
): Promise<ResolvedIndexServer> {
	const { javaExe, jarPath, jarDir, jvmFlags, userJvmArgs, outputChannel } = options;
	const args = [
		...jvmFlags,
		`-Djavals.treeSitter.dir=${jarDir}`,
		...userJvmArgs,
		'-cp',
		jarPath,
		INDEX_SERVER_MAIN,
		'--bind',
		bind,
		'--id',
		entry.id,
	];

	outputChannel?.appendLine(
		`[javals] spawning index server id=${entry.id} bind=${bind}`,
	);

	const child = spawn(javaExe, args, {
		env: {
			...process.env,
			JAVALS_TREE_SITTER_DIR: jarDir,
		},
		detached: true,
		stdio: ['ignore', 'pipe', 'pipe'],
		windowsHide: true,
	});
	child.unref();

	const onStderr = (chunk: Buffer | string) => {
		const text = chunk.toString();
		for (const line of text.split(/\r?\n/)) {
			if (line.length > 0) {
				outputChannel?.appendLine(`[javals:index:${entry.id}] ${line}`);
			}
		}
	};
	child.stderr?.on('data', onStderr);

	try {
		const handshake = await waitForHandshake(child, entry.id, HANDSHAKE_TIMEOUT_MS);
		const endpoint = `${handshake.host}:${handshake.port}`;
		outputChannel?.appendLine(
			`[javals] index server id=${entry.id} listening at ${endpoint}`,
		);

		// Drop pipes after handshake so the detached JVM is not held open by the IDE.
		child.stdout?.removeAllListeners('data');
		child.stderr?.removeListener('data', onStderr);
		child.stdout?.destroy();
		child.stderr?.destroy();

		return {
			id: entry.id,
			endpoint,
			roles: normalizeRoles(entry.roles),
			child,
		};
	} catch (err) {
		child.stderr?.removeListener('data', onStderr);
		throw err;
	}
}

function waitForHandshake(
	child: ChildProcess,
	id: string,
	timeoutMs: number,
): Promise<{ host: string; port: number }> {
	return new Promise((resolve, reject) => {
		let settled = false;
		let buffer = '';
		let host: string | undefined;
		let port: number | undefined;

		const timer = setTimeout(() => {
			finish(new Error(
				`Timed out waiting for INDEX_SERVER_PORT handshake from index server id=${id}`,
			));
		}, timeoutMs);

		const finish = (err?: Error) => {
			if (settled) {
				return;
			}
			settled = true;
			clearTimeout(timer);
			child.stdout?.removeListener('data', onData);
			child.removeListener('error', onError);
			child.removeListener('exit', onExit);
			if (err) {
				try {
					child.kill();
				} catch {
					// Best-effort.
				}
				reject(err);
				return;
			}
			resolve({ host: host ?? '127.0.0.1', port: port! });
		};

		const onData = (chunk: Buffer | string) => {
			buffer += chunk.toString();
			const lines = buffer.split(/\r?\n/);
			buffer = lines.pop() ?? '';
			for (const line of lines) {
				const trimmed = line.trim();
				if (trimmed.startsWith('INDEX_SERVER_PORT=')) {
					const value = Number(trimmed.slice('INDEX_SERVER_PORT='.length));
					if (Number.isInteger(value) && value > 0) {
						port = value;
					}
				} else if (trimmed.startsWith('INDEX_SERVER_HOST=')) {
					const value = trimmed.slice('INDEX_SERVER_HOST='.length).trim();
					if (value) {
						host = value;
					}
				}
			}
			if (port !== undefined) {
				finish();
			}
		};

		const onError = (err: Error) => {
			finish(err);
		};

		const onExit = (code: number | null, signal: NodeJS.Signals | null) => {
			finish(new Error(
				`Index server id=${id} exited before handshake (code=${code}, signal=${signal})`,
			));
		};

		if (!child.stdout) {
			finish(new Error(`Index server id=${id} has no stdout pipe`));
			return;
		}

		child.stdout.on('data', onData);
		child.once('error', onError);
		child.once('exit', onExit);
	});
}

function normalizeRoles(roles: string[] | undefined): string[] {
	if (!Array.isArray(roles) || roles.length === 0) {
		return [...DEFAULT_ROLES];
	}
	return roles
		.filter((role): role is string => typeof role === 'string' && role.trim().length > 0)
		.map((role) => role.trim());
}
