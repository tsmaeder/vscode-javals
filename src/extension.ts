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
let skillPluginPath: string | undefined;
let vscodeMcpEndpoint: { url: string; token: string } | undefined;
let mcpDefinitionsChanged: vscode.EventEmitter<void> | undefined;
const JAR_URI_SCHEME = 'jar';
const MCP_SERVER_NAME = 'java-ls';
const MCP_PROVIDER_ID = 'javals.mcp';

interface McpEndpointParams {
	url?: string;
	token?: string;
}

export async function activate(context: vscode.ExtensionContext): Promise<void> {
	outputChannel = vscode.window.createOutputChannel('JavaLS');
	context.subscriptions.push(outputChannel);
	context.subscriptions.push(
		vscode.workspace.registerTextDocumentContentProvider(
			JAR_URI_SCHEME,
			new JarTextDocumentContentProvider(outputChannel),
		),
	);

	registerSkillPlugin(context);
	registerVsCodeMcpProvider(context);

	context.subscriptions.push(
		vscode.commands.registerCommand('javals.showOutputChannel', () => {
			outputChannel?.show(true);
		}),
		vscode.commands.registerCommand('javals.restartServer', async () => {
			await restartClient(context);
		}),
		vscode.workspace.onDidChangeConfiguration((event) => {
			if (event.affectsConfiguration('javals.mcp.enabled')) {
				void restartClient(context);
				return;
			}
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
	unregisterMcpServer();
	unregisterSkillPlugin();
	if (client) {
		await client.stop();
		client = undefined;
	}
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

	const initializationOptions: Record<string, unknown> = {
		indexClassFileContents: config.get<boolean>('indexClassFileContents', true),
		prunedSourceIndexing: config.get<boolean>('prunedSourceIndexing', true),
		identifierIndex: config.get<'bloom' | 'inverted'>('identifierIndex', 'bloom'),
		indexCache: config.get<boolean>('indexCache', true),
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
		mcp: config.get<boolean>('mcp.enabled', false),
	};

	const clientOptions: LanguageClientOptions = {
		documentSelector: [{ scheme: 'file', language: 'java' },
			{ scheme: 'jar', language: 'java' }],
		outputChannel,
		initializationOptions,
	};

	client = new LanguageClient('javals', 'JavaLS', serverOptions, clientOptions);
	client.onNotification('javals/mcpEndpoint', (params: McpEndpointParams) => {
		registerMcpServer(params);
	});

	try {
		await client.start();
	} catch (err) {
		const message = err instanceof Error ? err.message : String(err);
		outputChannel?.appendLine(`[javals] failed to start: ${message}`);
		void vscode.window.showErrorMessage(`JavaLS failed to start: ${message}`);
	}
}

function registerMcpServer(params: McpEndpointParams | undefined): void {
	const url = params?.url;
	const token = params?.token;
	if (!url || !token) {
		outputChannel?.appendLine('[javals] MCP endpoint notification missing url or token');
		return;
	}

	const cursorMcp = vscode.cursor?.mcp;
	if (typeof cursorMcp?.registerServer === 'function') {
		try {
			cursorMcp.unregisterServer(MCP_SERVER_NAME);
		} catch {
			// First registration has nothing to unregister.
		}
		cursorMcp.registerServer({
			name: MCP_SERVER_NAME,
			server: mcpServerConnection(url, token),
		});
		outputChannel?.appendLine(`[javals] registered MCP server ${MCP_SERVER_NAME} at ${url}`);
		return;
	}

	if (mcpDefinitionsChanged) {
		vscodeMcpEndpoint = { url, token };
		mcpDefinitionsChanged.fire();
		outputChannel?.appendLine(`[javals] registered MCP server ${MCP_SERVER_NAME} at ${url}`);
		return;
	}

	outputChannel?.appendLine(`[javals] MCP endpoint ready at ${url} (editor MCP registration API unavailable)`);
}

function unregisterMcpServer(): void {
	if (vscodeMcpEndpoint) {
		vscodeMcpEndpoint = undefined;
		mcpDefinitionsChanged?.fire();
	}
	try {
		vscode.cursor?.mcp?.unregisterServer(MCP_SERVER_NAME);
	} catch {
		// Ignore if the editor has no MCP registration API or nothing was registered.
	}
}

function registerVsCodeMcpProvider(context: vscode.ExtensionContext): void {
	if (typeof vscode.cursor?.mcp?.registerServer === 'function') {
		return;
	}

	mcpDefinitionsChanged = new vscode.EventEmitter<void>();
	try {
		const registration = vscode.lm.registerMcpServerDefinitionProvider(MCP_PROVIDER_ID, {
			onDidChangeMcpServerDefinitions: mcpDefinitionsChanged.event,
			provideMcpServerDefinitions: () => vscodeMcpDefinitions(),
		});
		context.subscriptions.push(mcpDefinitionsChanged, registration);
	} catch {
		mcpDefinitionsChanged.dispose();
		mcpDefinitionsChanged = undefined;
	}
}

function vscodeMcpDefinitions(): vscode.McpHttpServerDefinition[] {
	if (!vscodeMcpEndpoint) {
		return [];
	}
	const connection = mcpServerConnection(vscodeMcpEndpoint.url, vscodeMcpEndpoint.token);
	return [
		new vscode.McpHttpServerDefinition(
			MCP_SERVER_NAME,
			vscode.Uri.parse(connection.url),
			connection.headers,
		),
	];
}

function mcpServerConnection(url: string, token: string): { url: string; headers: Record<string, string> } {
	const separator = url.includes('?') ? '&' : '?';
	return {
		url: `${url}${separator}token=${encodeURIComponent(token)}`,
		headers: {
			Authorization: `Bearer ${token}`,
			'X-Javals-Mcp-Token': token,
		},
	};
}

function registerSkillPlugin(context: vscode.ExtensionContext): void {
	const plugins = vscode.cursor?.plugins;
	if (!plugins?.registerPath) {
		return;
	}
	skillPluginPath = path.join(context.extensionPath, 'cursor-plugins');
	try {
		plugins.registerPath(skillPluginPath);
		outputChannel?.appendLine(`[javals] registered skill plugin path ${skillPluginPath}`);
	} catch (err) {
		const message = err instanceof Error ? err.message : String(err);
		outputChannel?.appendLine(`[javals] failed to register skill plugin path: ${message}`);
	}
}

function unregisterSkillPlugin(): void {
	if (!skillPluginPath) {
		return;
	}
	try {
		vscode.cursor?.plugins?.unregisterPath(skillPluginPath);
	} catch {
		// Ignore if the editor has no plugin registration API.
	}
	skillPluginPath = undefined;
}

async function restartClient(context: vscode.ExtensionContext): Promise<void> {
	unregisterMcpServer();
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
