/**
 * Copyright 2026 by Anysphere Inc.
 * Licensed under the MIT License.
 *
 * Author: Thomas Mäder, Castle Ridge Software
 *
 * SPDX-License-Identifier: MIT
 * 
 * Copies the shaded JavaLS, maven-extractor, and gradle-extractor jars from the
 * sibling Maven project into the extension's server/ directory so that
 * `vsce package` (and local runs in bundled mode) can ship/launch them. The
 * importers must sit next to java-ls.jar so ImporterJarLocator can find them.
 * Also copies tree-sitter native platform directories (windows-x64, linux-x64,
 * macos-arm64) so the Kotlin indexer can resolve them via javals.treeSitter.dir
 * as {dir}/{os}-{arch}/.
 *
 * Invoked via `npm run sync-server`, and also as part of `vscode:prepublish`.
 *
 */
const fs = require('fs');
const path = require('path');

const extensionRoot = path.resolve(__dirname, '..');
const devProjectRelative = process.env.JAVALS_DEV_PROJECT || '../java-ls';
const sourceTargetDir = path.resolve(
	extensionRoot,
	devProjectRelative,
	'java-ls',
	'target',
);
const targetDir = path.join(extensionRoot, 'server');

const jars = ['java-ls.jar', 'maven-extractor.jar', 'gradle-extractor.jar'];

const missing = jars.filter((name) => !fs.existsSync(path.join(sourceTargetDir, name)));
if (missing.length > 0) {
	for (const name of missing) {
		console.error(`[sync-server] source jar not found: ${path.join(sourceTargetDir, name)}`);
	}
	console.error(
		`[sync-server] build them with 'mvn -pl java-ls -am package' in ${path.resolve(
			extensionRoot,
			devProjectRelative,
		)}`,
	);
	process.exit(1);
}

fs.mkdirSync(targetDir, { recursive: true });
for (const name of jars) {
	const sourceJar = path.join(sourceTargetDir, name);
	const targetJar = path.join(targetDir, name);
	fs.copyFileSync(sourceJar, targetJar);
	console.log(`[sync-server] copied ${sourceJar} -> ${targetJar}`);
}

const platformStems = ['windows-x64', 'linux-x64', 'macos-arm64'];
const nativeSourceRoots = [
	sourceTargetDir,
	path.resolve(extensionRoot, devProjectRelative, 'java-indexing', 'target', 'natives'),
];
const staleFlatNatives = [
	'tree-sitter.dll',
	'tree-sitter-kotlin.dll',
	'libtree-sitter.so',
	'libtree-sitter-kotlin.so',
	'libtree-sitter.dylib',
	'libtree-sitter-kotlin.dylib',
];

for (const name of staleFlatNatives) {
	const stale = path.join(targetDir, name);
	if (fs.existsSync(stale)) {
		fs.unlinkSync(stale);
		console.log(`[sync-server] removed stale flat native ${stale}`);
	}
}

let copiedNatives = 0;
for (const stem of platformStems) {
	let source = null;
	for (const root of nativeSourceRoots) {
		const candidate = path.join(root, stem);
		if (fs.existsSync(candidate) && fs.statSync(candidate).isDirectory()) {
			source = candidate;
			break;
		}
	}
	if (!source) {
		continue;
	}
	const dest = path.join(targetDir, stem);
	fs.cpSync(source, dest, { recursive: true });
	console.log(`[sync-server] copied ${source} -> ${dest}`);
	copiedNatives += 1;
}
if (copiedNatives === 0) {
	console.warn(
		`[sync-server] no tree-sitter platform natives found under ${nativeSourceRoots.join(' or ')}; ` +
			`Kotlin indexing will fail until windows-x64/linux-x64/macos-arm64 are present beside java-ls.jar`,
	);
}
