/**
 * Copyright 2026 by Anysphere Inc.
 * Licensed under the MIT License.
 *
 * Author: Thomas Mäder, Castle Ridge Software
 *
 * SPDX-License-Identifier: MIT
 */
import * as fs from 'fs';
import * as path from 'path';
import * as vscode from 'vscode';
import JSZip = require('jszip');
import {
	DidChangeConfigurationNotification,
	LanguageClient,
	LanguageClientOptions,
	ServerOptions,
	TransportKind,
} from 'vscode-languageclient/node';

import {
	ensureIndexServers,
	probeConfiguredIndexServers,
	probeIndexServer,
	readIndexServerPreferences,
	ResolvedIndexServer,
	stopIndexServers,
	toInitializationIndexServers,
} from './indexServers';
import { resolveServerJar, ServerMode } from './serverResolver';

const JAVAC_JVM_FLAGS: string[] = [
	'--enable-native-access=ALL-UNNAMED',
	'--add-exports', 'jdk.compiler/com.sun.tools.javac.main=ALL-UNNAMED',
	'--add-exports', 'jdk.compiler/com.sun.tools.javac.api=ALL-UNNAMED',
	'--add-exports', 'jdk.compiler/com.sun.tools.javac.code=ALL-UNNAMED',
	'--add-exports', 'jdk.compiler/com.sun.tools.javac.comp=ALL-UNNAMED',
	'--add-exports', 'jdk.compiler/com.sun.tools.javac.file=ALL-UNNAMED',
	'--add-exports', 'jdk.compiler/com.sun.tools.javac.jvm=ALL-UNNAMED',
	'--add-exports', 'jdk.compiler/com.sun.tools.javac.util=ALL-UNNAMED',
	'--add-opens', 'jdk.compiler/com.sun.tools.javac.code=ALL-UNNAMED',
	'--add-opens', 'jdk.compiler/com.sun.tools.javac.jvm=ALL-UNNAMED',
	'--add-opens', 'jdk.compiler/com.sun.tools.javac.tree=ALL-UNNAMED',
];

let client: LanguageClient | undefined;
let outputChannel: vscode.OutputChannel | undefined;
/** Resolved index servers attached for the current LS session (may include in-session children). */
let attachedIndexServers: ResolvedIndexServer[] = [];
/** When true, skip auto-probe on the next LS start (used after Stop). */
let skipIndexServerAttach = false;
const JAR_URI_SCHEME = 'jar';

export async function activate(context: vscode.ExtensionContext): Promise<void> {
	outputChannel = vscode.window.createOutputChannel('JavaLS');
	context.subscriptions.push(outputChannel);
	context.subscriptions.push(
		vscode.workspace.registerTextDocumentContentProvider(
			JAR_URI_SCHEME,
			new JarTextDocumentContentProvider(outputChannel),
		),
	);

	context.subscriptions.push(
		vscode.commands.registerCommand('javals.showOutputChannel', () => {
			outputChannel?.show(true);
		}),
		vscode.commands.registerCommand('javals.restartServer', async () => {
			await restartClient(context);
		}),
		vscode.commands.registerCommand('javals.startIndexServers', async () => {
			await startIndexServersCommand(context);
		}),
		vscode.commands.registerCommand('javals.stopIndexServers', async () => {
			await stopIndexServersCommand(context);
		}),
		vscode.workspace.onDidChangeConfiguration((event) => {
			if (
				!client
				|| (
					!event.affectsConfiguration('javals.references')
					&& !event.affectsConfiguration('javals.workspaceSymbolCap')
				)
			) {
				return;
			}
			const config = vscode.workspace.getConfiguration('javals');
			void client.sendNotification(DidChangeConfigurationNotification.type, {
				settings: {
					javals: {
						references: referencesOptions(config),
						workspaceSymbolCap: config.get<number>('workspaceSymbolCap', 0),
					},
				},
			});
		}),
	);

	await startClient(context);
}

export async function deactivate(): Promise<void> {
	if (client) {
		await client.stop();
		client = undefined;
	}
	// Intentionally leave index-server JVMs running so they outlive the IDE.
	attachedIndexServers = attachedIndexServers.map(({ child: _child, ...rest }) => rest);
}

async function startIndexServersCommand(context: vscode.ExtensionContext): Promise<void> {
	const config = vscode.workspace.getConfiguration('javals');
	const prefs = readIndexServerPreferences(config);
	if (prefs.length === 0) {
		void vscode.window.showWarningMessage('JavaLS: no index servers configured in javals.indexServers.');
		return;
	}

	let resolvedJar;
	try {
		resolvedJar = resolveServerJar({
			extensionPath: context.extensionPath,
			mode: config.get<ServerMode>('serverMode', 'auto'),
			devProjectPath: config.get<string>('devProjectPath', '../java-ls'),
		});
	} catch (err) {
		const message = err instanceof Error ? err.message : String(err);
		outputChannel?.appendLine(`[javals] ${message}`);
		void vscode.window.showErrorMessage(`JavaLS: ${message}`);
		return;
	}

	const javaExe = resolveJavaExecutable(config.get<string>('javaHome', ''));
	if (!javaExe) {
		const hint = 'Set "javals.javaHome" or JAVA_HOME to a Java 17+ installation.';
		outputChannel?.appendLine(`[javals] ${hint}`);
		void vscode.window.showErrorMessage(`JavaLS: no Java executable found. ${hint}`);
		return;
	}

	const jarDir = path.dirname(resolvedJar.jarPath);
	try {
		const ensured = await ensureIndexServers({
			javaExe,
			jarPath: resolvedJar.jarPath,
			jarDir,
			jvmFlags: JAVAC_JVM_FLAGS,
			userJvmArgs: config.get<string[]>('jvmArgs', []),
			servers: prefs,
			outputChannel,
		});
		attachedIndexServers = ensured;
		skipIndexServerAttach = false;
		await restartClient(context);
		void vscode.window.showInformationMessage(
			`JavaLS: attached ${ensured.length} index server(s).`,
		);
	} catch (err) {
		const message = err instanceof Error ? err.message : String(err);
		outputChannel?.appendLine(`[javals] failed to start index servers: ${message}`);
		void vscode.window.showErrorMessage(`JavaLS: failed to start index servers: ${message}`);
	}
}

async function stopIndexServersCommand(context: vscode.ExtensionContext): Promise<void> {
	const config = vscode.workspace.getConfiguration('javals');
	const targets = attachedIndexServers.length > 0
		? attachedIndexServers
		: await probeConfiguredIndexServers(readIndexServerPreferences(config), outputChannel);

	await stopIndexServers(targets, outputChannel);
	attachedIndexServers = [];
	skipIndexServerAttach = true;
	await restartClient(context);
	void vscode.window.showInformationMessage(
		targets.length > 0
			? `JavaLS: stopped ${targets.length} index server(s).`
			: 'JavaLS: no index servers were running.',
	);
}

async function startClient(context: vscode.ExtensionContext): Promise<void> {
	const config = vscode.workspace.getConfiguration('javals');
	const mode = config.get<ServerMode>('serverMode', 'auto');
	const devProjectPath = config.get<string>('devProjectPath', '../java-ls');
	const userJvmArgs = config.get<string[]>('jvmArgs', []);
	const debugWaitForDebugger = config.get<boolean>('debug', false);
	const debugPort = resolveDebugPort(config);

	let resolved;
	try {
		resolved = resolveServerJar({
			extensionPath: context.extensionPath,
			mode,
			devProjectPath,
		});
	} catch (err) {
		const message = err instanceof Error ? err.message : String(err);
		outputChannel?.appendLine(`[javals] ${message}`);
		void vscode.window.showErrorMessage(`JavaLS: ${message}`);
		return;
	}

	const javaExe = resolveJavaExecutable(config.get<string>('javaHome', ''));
	if (!javaExe) {
		const hint = 'Set "javals.javaHome" or JAVA_HOME to a Java 17+ installation.';
		outputChannel?.appendLine(`[javals] ${hint}`);
		void vscode.window.showErrorMessage(`JavaLS: no Java executable found. ${hint}`);
		return;
	}

	const jarDir = path.dirname(resolved.jarPath);
	outputChannel?.appendLine(`[javals] mode=${resolved.mode} jar=${resolved.jarPath}`);
	outputChannel?.appendLine(`[javals] java=${javaExe}`);
	outputChannel?.appendLine(`[javals] treeSitter.dir=${jarDir}`);

	const debugJvmArgs = debugWaitForDebugger
		? [`-agentlib:jdwp=transport=dt_socket,quiet=y,server=y,suspend=y,address=*:${debugPort}`]
		: [];
	if (debugWaitForDebugger) {
		outputChannel?.appendLine(`[javals] debugger wait enabled on port ${debugPort}`);
	}

	// tree-sitter natives live under {jarDir}/{os}-{arch}/; point the server at
	// jarDir so TreeSitterNatives can resolve the host platform subdirectory.
	const args = [
		...JAVAC_JVM_FLAGS,
		`-Djavals.treeSitter.dir=${jarDir}`,
		...userJvmArgs,
		...debugJvmArgs,
		'-jar',
		resolved.jarPath,
	];
	const serverEnv = {
		...process.env,
		JAVALS_TREE_SITTER_DIR: jarDir,
	};
	const serverOptions: ServerOptions = {
		run: { command: javaExe, args, options: { env: serverEnv }, transport: TransportKind.stdio },
		debug: { command: javaExe, args, options: { env: serverEnv }, transport: TransportKind.stdio },
	};

	const indexServersForInit = await resolveIndexServersForInit(config);
	const initializationOptions: Record<string, unknown> = {
		indexClassFileContents: config.get<boolean>('indexClassFileContents', true),
		prunedSourceIndexing: config.get<boolean>('prunedSourceIndexing', true),
		identifierIndex: config.get<'bloom' | 'inverted'>('identifierIndex', 'bloom'),
		workspaceSymbolCap: config.get<number>('workspaceSymbolCap', 0),
		references: referencesOptions(config),
		backend: {
			sourceIndexer: config.get<'javac' | 'ecj' | 'turbine'>('backend.sourceIndexer', 'turbine'),
			classIndexer: config.get<'asm' | 'turbine'>('backend.classIndexer', 'turbine'),
			compiler: config.get<'javac' | 'ecj'>('backend.compiler', 'ecj'),
		},
		importers: config.get<Record<string, string>>('importers', {
			maven: 'maven-extractor.jar',
			gradle: 'gradle-extractor.jar',
		}),
		maven: {
			generatedSourceRules: config.get<object[]>('maven.generatedSourceRules', []),
		},
	};

	if (indexServersForInit.length > 0) {
		initializationOptions.indexServers = toInitializationIndexServers(indexServersForInit);
		initializationOptions.delegationPolicy = config.get<'local' | 'maven-jdk'>('delegationPolicy', 'maven-jdk');
		outputChannel?.appendLine(
			`[javals] attaching ${indexServersForInit.length} index server(s) ` +
				`(policy=${initializationOptions.delegationPolicy})`,
		);
	}

	const clientOptions: LanguageClientOptions = {
		documentSelector: [{ scheme: 'file', language: 'java' },
			{ scheme: 'jar', language: 'java' }],
		outputChannel,
		initializationOptions,
	};

	client = new LanguageClient('javals', 'JavaLS', serverOptions, clientOptions);

	try {
		await client.start();
	} catch (err) {
		const message = err instanceof Error ? err.message : String(err);
		outputChannel?.appendLine(`[javals] failed to start: ${message}`);
		void vscode.window.showErrorMessage(`JavaLS failed to start: ${message}`);
	}
}

/**
 * Prefer endpoints already resolved this session (e.g. after Start).
 * Otherwise probe preference binds so a surviving JVM is reattached on LS start.
 */
async function resolveIndexServersForInit(
	config: vscode.WorkspaceConfiguration,
): Promise<ResolvedIndexServer[]> {
	if (skipIndexServerAttach) {
		return [];
	}

	if (attachedIndexServers.length > 0) {
		const stillUp: ResolvedIndexServer[] = [];
		for (const server of attachedIndexServers) {
			const colon = server.endpoint.lastIndexOf(':');
			if (colon < 0) {
				continue;
			}
			const host = server.endpoint.slice(0, colon);
			const port = Number(server.endpoint.slice(colon + 1));
			if (!Number.isInteger(port) || port <= 0) {
				continue;
			}
			if (await probeIndexServer(host, port)) {
				stillUp.push(server);
			} else {
				outputChannel?.appendLine(
					`[javals] index server id=${server.id} at ${server.endpoint} is no longer reachable`,
				);
			}
		}
		attachedIndexServers = stillUp;
		return stillUp;
	}

	const prefs = readIndexServerPreferences(config);
	const probed = await probeConfiguredIndexServers(prefs, outputChannel);
	attachedIndexServers = probed;
	return probed;
}

async function restartClient(context: vscode.ExtensionContext): Promise<void> {
	if (client) {
		try {
			await client.stop();
		} catch {
			// Best-effort stop before restart.
		}
		client = undefined;
	}
	await startClient(context);
}

function referencesOptions(config: vscode.WorkspaceConfiguration): { inJars: boolean; inJdk: boolean } {
	return {
		inJars: config.get<boolean>('references.inJars', false),
		inJdk: config.get<boolean>('references.inJdk', false),
	};
}

function resolveJavaExecutable(configuredJavaHome: string): string | undefined {
	const binary = process.platform === 'win32' ? 'java.exe' : 'java';

	const candidates: string[] = [];
	if (configuredJavaHome) {
		candidates.push(path.join(configuredJavaHome, 'bin', binary));
	}
	if (process.env.JAVA_HOME) {
		candidates.push(path.join(process.env.JAVA_HOME, 'bin', binary));
	}

	for (const candidate of candidates) {
		if (isExecutableFile(candidate)) {
			return candidate;
		}
	}

	return binary;
}

function resolveDebugPort(config: vscode.WorkspaceConfiguration): number {
	const configuredDebugPort = config.get<number>('debugPort', 9000);
	if (
		typeof configuredDebugPort === 'number'
		&& Number.isInteger(configuredDebugPort)
		&& configuredDebugPort >= 1
		&& configuredDebugPort <= 65535
	) {
		return configuredDebugPort;
	}
	return 9000;
}

function isExecutableFile(p: string): boolean {
	try {
		return fs.statSync(p).isFile();
	} catch {
		return false;
	}
}

class JarTextDocumentContentProvider implements vscode.TextDocumentContentProvider {
	public constructor(private readonly channel: vscode.OutputChannel | undefined) {}

	public async provideTextDocumentContent(uri: vscode.Uri): Promise<string | undefined> {
		const parsed = parseJarUri(uri);
		if (!parsed) {
			this.channel?.appendLine(`[javals] unsupported jar uri: ${uri.toString()}`);
			return undefined;
		}

		try {
			const archiveBytes = await fs.promises.readFile(parsed.archiveFsPath);
			const archive = await JSZip.loadAsync(archiveBytes);
			const entry = archive.file(parsed.entryPath);

			if (!entry) {
				this.channel?.appendLine(`[javals] missing jar entry: ${parsed.entryPath}`);
				return undefined;
			}

			return await entry.async('string');
		} catch (err) {
			const message = err instanceof Error ? err.message : String(err);
			this.channel?.appendLine(`[javals] failed to load jar uri ${uri.toString()}: ${message}`);
			return undefined;
		}
	}
}

function parseJarUri(uri: vscode.Uri): { archiveFsPath: string; entryPath: string } | undefined {
	if (uri.scheme !== JAR_URI_SCHEME) {
		return undefined;
	}

	const fileUri = decodeURI(uri.path);
	const separatorIndex = fileUri.indexOf('!/');
	if (separatorIndex < 0) {
		return undefined;
	}

	const archiveUri = vscode.Uri.parse(fileUri.slice(0, separatorIndex));
	if (archiveUri.scheme !== 'file') {
		return undefined;
	}

	const rawEntryPath = fileUri.slice(separatorIndex + 2);
	const entryPath = rawEntryPath.replace(/^\/+/, '');
	if (!entryPath) {
		return undefined;
	}

	return {
		archiveFsPath: archiveUri.fsPath,
		entryPath,
	};
}
