#!/usr/bin/env node
// Architectural boundary & repo hygiene checks for AhaStudio.
// Enforces sub-service / sub-store type-only boundaries, renderer/main separation,
// CLI-vs-router idempotent action parity, and tracked repository cleanliness.

import { execFileSync } from 'node:child_process';
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { basename, dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import ts from 'typescript';

const ORCHESTRATION_SUB_SERVICES = new Set([
  'board-service.ts',
  'review-service.ts',
  'integration-service.ts',
  'delegation-service.ts',
  'worker-lifecycle-service.ts',
  'verification-service.ts',
]);

const ORCHESTRATION_SUB_STORES = new Set([
  'orchestration-lifecycle-store.ts',
  'orchestration-mailbox-store.ts',
  'orchestration-security-store.ts',
]);

const FORBIDDEN_SUB_SERVICE_RUNTIME_IMPORTS = new Set([
  './orchestration-service.js',
  './orchestration-service.ts',
  './orchestration-store.js',
  './orchestration-store.ts',
  './board-service.js',
  './review-service.js',
  './integration-service.js',
  './delegation-service.js',
  './worker-lifecycle-service.js',
  './verification-service.js',
]);

const FORBIDDEN_SUB_STORE_RUNTIME_IMPORTS = new Set([
  './orchestration-store.js',
  './orchestration-store.ts',
  './orchestration-service.js',
  './orchestration-service.ts',
]);

/**
 * Audited Golden Kernel modules inside `electron/orchestration/` that `electron/swarm/` is
 * permitted to import (docs/swarm-v2-architecture.md §3.1). Every other module in
 * `electron/orchestration/` is legacy v1 runtime and must stay unreachable from `electron/swarm/`.
 */
export const SWARM_ALLOWED_ORCHESTRATION_KERNELS = new Set([
  // Kernel 1: Multi-CLI session & process drivers
  'agent-session-driver',
  'codex-app-server-pilot',
  'headless-workers',
  'worker-launch-catalog',
  'codex-catalog',
  'worker-timeline',
  'windows-codex-job',
  // Kernel 2: Git worktree placement
  'worker-worktree-placement',
  // Kernel 3: Permission policy & collaboration settings
  'permission-policy',
  'agent-permissions',
  'orchestration-settings',
  // Kernel 4: Shared value types & errors
  'orchestration-types',
]);

/** Same allowlist under its platform-wide name: `electron/workstream/` shares it with `electron/swarm/`. */
export const GOLDEN_KERNEL_ORCHESTRATION_MODULES = SWARM_ALLOWED_ORCHESTRATION_KERNELS;

/**
 * Small pure helper modules in `electron/orchestration/` that Golden Kernels may internally depend
 * on, without exposing non-kernel orchestration modules.
 */
export const GOLDEN_KERNEL_INTERNAL_HELPERS = new Set([
  'mcp-tool-permissions',
  'codex-thread-history',
  'context-watermark',
]);

function isWorkstreamTarget(target) {
  return target === 'electron/workstream' || target.startsWith('electron/workstream/');
}

function stripModuleExt(pathText) {
  return pathText.replace(/\.(ts|tsx|mts|cts|js|mjs|cjs)$/, '');
}

function resolveRepoRelativeTarget(root, fromFile, specifier) {
  if (!specifier.startsWith('.')) return null;
  const resolved = resolve(dirname(fromFile), specifier);
  return stripModuleExt(relative(root, resolved).replace(/\\/g, '/'));
}

const FORBIDDEN_TRACKED_PATH_PATTERNS = [
  /^\.codex-pilot-test-[^/]+(\/|$)/,
  /(^|\/)\.aha-worktrees(\/|$)/,
  /\.aha-worktrees\//,
];

/** P6: retired JSON stores, one-time importers and their fallback paths stay deleted. */
export const RETIRED_MODULES = [
  'electron/persistence/atomic-snapshot-writer',
  'electron/persistence/versioned-snapshot-repository',
  'electron/project-brain/memory-legacy-import',
  'electron/project-brain/snapshot',
  'electron/settings-migration',
];
/** Legacy business files under the old `<userData>` layout. ADR-01: never read, written, migrated or deleted. */
export const RETIRED_FILE_NAMES = [
  'orchestration-state.json', 'swarm-state.json', 'agent-sessions.json', 'brain.json', 'workspace-state.json',
  'auto-history.json', 'user-history.json', 'projects.json', 'legacy-brain-imported.json', 'swarm-legacy-import.json',
  'worktree-setup.json', 'sqlite-preview',
];
export const RETIRED_IDENTIFIERS = [
  'AtomicSnapshotWriter', 'VersionedSnapshotRepository', 'BrainSnapshot', 'readLegacyBrainStatus', 'legacyBrainLines',
  'migrateSettings', 'legacyStorageFile', 'storageFile', 'importLegacy', 'LEGACY_IMPORT_MARKER', 'LEGACY_IMPORT_MARKER_KEY',
  'LEGACY_DIRECTORIES_KEY', 'readLegacyDirectories', 'planLegacyImport', 'createMemoryHistory', 'memoryHistoryFiles',
];

function retiredMentions(path, relativePath, violations) {
  const sf = ts.createSourceFile(path, readFileSync(path, 'utf8'), ts.ScriptTarget.Latest, true);
  const names = new Set(RETIRED_IDENTIFIERS);
  const fileName = (text) => RETIRED_FILE_NAMES.find((name) => text === name || text.endsWith(`/${name}`) || text.endsWith(`\\${name}`));
  const report = (node, what) => {
    const line = sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1;
    violations.push(`${relativePath}:${line}: ${what} belongs to a retired JSON store or importer (P6).`);
  };
  function visit(node) {
    if (ts.isIdentifier(node) && names.has(node.text)) report(node, `"${node.text}"`);
    else if (ts.isStringLiteralLike(node) || ts.isTemplateHead(node) || ts.isTemplateMiddle(node) || ts.isTemplateTail(node)) {
      const name = fileName(node.text) ?? (node.text === 'workstream:import-legacy' ? node.text : undefined);
      if (name) report(node, `"${name}"`);
    }
    ts.forEachChild(node, visit);
  }
  visit(sf);
}

function walkSourceFiles(dirPath, includeRoomScripts = false) {
  if (!existsSync(dirPath)) return [];
  const results = [];
  for (const entry of readdirSync(dirPath)) {
    const full = join(dirPath, entry);
    const stat = statSync(full);
    if (stat.isDirectory()) {
      results.push(...walkSourceFiles(full, includeRoomScripts));
    } else if (includeRoomScripts ? /\.[cm]?[jt]sx?$/i.test(entry)
        : /\.(ts|tsx|mts|cts|js|mjs|cjs)$/.test(entry) && !entry.endsWith('.d.ts')) {
      results.push(full);
    }
  }
  return results;
}

/**
 * Extracts module imports from a TypeScript source file, distinguishing pure type-only
 * imports (`import type ...` or `import { type A, type B }`) from runtime value imports.
 */
export function collectImports(filePath, sourceText, { strictDynamic = false } = {}) {
  const sf = ts.createSourceFile(
    filePath,
    sourceText,
    ts.ScriptTarget.Latest,
    true,
    filePath.endsWith('.tsx') ? ts.ScriptKind.TSX : filePath.endsWith('.jsx') ? ts.ScriptKind.JSX : ts.ScriptKind.TS,
  );
  const imports = [];

  for (const stmt of sf.statements) {
    if (ts.isImportDeclaration(stmt) && ts.isStringLiteral(stmt.moduleSpecifier)) {
      const specifier = stmt.moduleSpecifier.text;
      const clause = stmt.importClause;
      let isTypeOnly = false;
      if (clause) {
        if (clause.isTypeOnly) {
          isTypeOnly = true;
        } else if (
          !clause.name &&
          clause.namedBindings &&
          ts.isNamedImports(clause.namedBindings) &&
          clause.namedBindings.elements.length > 0 &&
          clause.namedBindings.elements.every((el) => el.isTypeOnly)
        ) {
          isTypeOnly = true;
        }
      }
      const line = sf.getLineAndCharacterOfPosition(stmt.getStart(sf)).line + 1;
      imports.push({ specifier, isTypeOnly, line });
    } else if (
      ts.isImportEqualsDeclaration(stmt) &&
      ts.isExternalModuleReference(stmt.moduleReference) &&
      ts.isStringLiteral(stmt.moduleReference.expression)
    ) {
      const line = sf.getLineAndCharacterOfPosition(stmt.getStart(sf)).line + 1;
      imports.push({
        specifier: stmt.moduleReference.expression.text,
        isTypeOnly: Boolean(stmt.isTypeOnly),
        line,
      });
    } else if (ts.isExportDeclaration(stmt) && stmt.moduleSpecifier && ts.isStringLiteral(stmt.moduleSpecifier)) {
      const specifier = stmt.moduleSpecifier.text;
      let isTypeOnly = Boolean(stmt.isTypeOnly);
      if (
        !isTypeOnly &&
        stmt.exportClause &&
        ts.isNamedExports(stmt.exportClause) &&
        stmt.exportClause.elements.length > 0 &&
        stmt.exportClause.elements.every((el) => el.isTypeOnly)
      ) {
        isTypeOnly = true;
      }
      const line = sf.getLineAndCharacterOfPosition(stmt.getStart(sf)).line + 1;
      imports.push({ specifier, isTypeOnly, line });
    }
  }

  function visit(node) {
    if (ts.isCallExpression(node)) {
      const arg = sqliteModuleArgument(node);
      const specifier = staticSpecifier(arg);
      if (arg && (specifier !== undefined || strictDynamic)) {
        const line = sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1;
        imports.push({ specifier, isTypeOnly: false, line });
      }
    } else if (
      ts.isImportTypeNode(node) &&
      ts.isLiteralTypeNode(node.argument) &&
      ts.isStringLiteral(node.argument.literal)
    ) {
      const line = sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1;
      imports.push({ specifier: node.argument.literal.text, isTypeOnly: true, line });
    }
    ts.forEachChild(node, visit);
  }
  visit(sf);
  return imports;
}

function extractStringSetLiteral(sourceText, varName) {
  const match = new RegExp(`(?:export\\s+)?const\\s+${varName}[^=]*=\\s*new\\s+Set\\s*\\(\\s*\\[([\\s\\S]*?)\\]\\s*\\)`, 'm').exec(sourceText);
  if (!match) return null;
  const items = [];
  const itemRegex = /['"]([^'"]+)['"]/g;
  let m;
  while ((m = itemRegex.exec(match[1])) !== null) {
    items.push(m[1]);
  }
  return new Set(items);
}

// Read literal declarations without executing the MCP server or its imports.
function workstreamToolNames(file, declarationName) {
  if (!existsSync(file)) return null;
  const source = ts.createSourceFile(file, readFileSync(file, 'utf8'), ts.ScriptTarget.Latest, true);
  for (const statement of source.statements.filter(ts.isVariableStatement)) {
    const decl = statement.declarationList.declarations.find((d) => d.name.getText(source) === declarationName);
    let value = decl?.initializer;
    if (!value) continue;
    while (ts.isAsExpression(value) || ts.isSatisfiesExpression(value) || ts.isParenthesizedExpression(value)) value = value.expression;
    if (declarationName.endsWith('TOOL_DEFS')) {
      if (!ts.isObjectLiteralExpression(value)) return null;
      const names = [];
      for (const prop of value.properties) {
        if (!ts.isPropertyAssignment(prop) || !(ts.isIdentifier(prop.name) || ts.isStringLiteral(prop.name))) return null;
        names.push(prop.name.text);
      }
      return new Set(names);
    }
    if (ts.isArrayLiteralExpression(value) && value.elements.every(ts.isStringLiteral)) {
      return new Set(value.elements.map((name) => name.text));
    }
  }
  return null;
}

function staticSpecifier(node) {
  if (!node) return;
  if (ts.isStringLiteralLike(node)) return node.text;
  if (ts.isParenthesizedExpression(node)) return staticSpecifier(node.expression);
  if (ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.PlusToken) {
    const left = staticSpecifier(node.left), right = staticSpecifier(node.right);
    if (left !== undefined && right !== undefined) return left + right;
  }
}

function sqliteModuleArgument(node) {
  if (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) return node.moduleSpecifier;
  if (ts.isExternalModuleReference(node)) return node.expression;
  if (ts.isImportTypeNode(node) && ts.isLiteralTypeNode(node.argument)) return node.argument.literal;
  if (!ts.isCallExpression(node)) return;
  const callee = node.expression;
  const name = ts.isIdentifier(callee) ? callee.text : ts.isPropertyAccessExpression(callee) ? callee.name.text
    : ts.isElementAccessExpression(callee) ? staticSpecifier(callee.argumentExpression) : undefined;
  if (callee.kind === ts.SyntaxKind.ImportKeyword || name === 'require' || name === 'getBuiltinModule') return node.arguments[0];
}

const sqliteWorkerModule = /^electron\/persistence\/sqlite\/(kernel|profile|worker|files|upgrade|app-state|runtime-sessions|runtime-orchestration|runtime-delivery|search-changes|search-worker|search-index|search-sources)$/;

function checkSqliteBoundary(root, path, relativePath, violations) {
  if (sqliteWorkerModule.test(stripModuleExt(relativePath))) return;
  const sf = ts.createSourceFile(path, readFileSync(path, 'utf8'), ts.ScriptTarget.Latest, true);
  function visit(node) {
    const value = staticSpecifier(sqliteModuleArgument(node));
    if (value) {
      const target = resolveRepoRelativeTarget(root, path, value);
      const privateTarget = target && (sqliteWorkerModule.test(target) ||
        (target === 'electron/persistence/sqlite/search-client' && relativePath !== 'electron/persistence/sqlite/client.ts'));
      const protocolType = relativePath === 'electron/persistence/sqlite/client.ts' && ((ts.isImportDeclaration(node) && node.importClause?.isTypeOnly) || (ts.isExportDeclaration(node) && node.isTypeOnly));
      if (value === 'node:sqlite' || (privateTarget && !protocolType)) {
        const line = sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1;
        violations.push(`${relativePath}:${line}: ${value} is private to the SQLite worker; use sqlite/client.`);
      }
    }
    ts.forEachChild(node, visit);
  }
  visit(sf);
}

// Ask for review when the prototype starts depending on another compiled system.
// The SQLite client owns the Profile. The shell must never load its private worker.
const ROOM_BRIDGES = new Set([
  'app-paths', 'main', 'workbench-frame', 'store', 'renderer-security',
  'ipc/asr', 'ipc/settings-window', 'asr/ws-transport', 'asr/xfyun-iat',
  'orchestration/codex-app-server-pilot', 'orchestration/context-watermark',
  'workstream/local-shared-space', 'git/git-service', 'persistence/sqlite/client',
  'product-room/agent', 'product-room/catalog', 'product-room/commands',
  'product-room/context', 'product-room/credential-guard', 'product-room/driver', 'product-room/evidence',
  'product-room/evidence-adapters', 'product-room/history', 'product-room/ipc',
  'product-room/probe', 'product-room/routing', 'product-room/scene-adapter',
  'product-room/service', 'product-room/source-context', 'product-room/team-runtime',
  'product-room/versions', 'product-room/proposal', 'product-room/changes',
]);

const qaModule = /(?:^|\/)(?:tests?|fixtures|qa|verify|test-pilot|synthetic-check)(?:[-./]|$)|\.test$/i;
const writeModule = /(?:executor|authori[sz]|auth(?:[-_]|challenge|grant|$)|approval|grant|apply[-_]?patch|patch[-_]?writer|write[-_]?service)/i;

function checkProductRoom(root, rel, violations) {
  for (const tree of ['electron/product-room', 'room-a']) {
    const domain = tree === 'electron/product-room';
    for (const file of walkSourceFiles(join(root, tree), true)) {
      const path = rel(file);
      const stem = stripModuleExt(path);
      if (!domain && qaModule.test(stem)) continue;
      const text = readFileSync(file, 'utf8');
      if (domain && (!path.endsWith('.ts') || /\/\/\/?\s*@ts-nocheck\b/i.test(text))) {
        violations.push(path + ': product-room domain requires checked .ts files (no @ts-nocheck).');
      }
      if (!domain && writeModule.test(stem)) {
        violations.push(path + ': executors and authorization modules must not live in room-a.');
      }
      for (const imp of collectImports(file, text, { strictDynamic: true })) {
        const at = path + ':' + imp.line + ': ';
        if (!imp.specifier) {
          violations.push(at + 'product-room imports must be statically resolvable.');
          continue;
        }
        const spec = imp.specifier.replace(/\\/g, '/').split(/[?#]/, 1)[0];
        const target = resolveRepoRelativeTarget(root, file, spec) ?? stripModuleExt(spec);
        const runtime = !imp.isTypeOnly;
        if (domain) {
          if (/(^|\/)(?:room-a|dist-electron|src)(\/|$)/.test(target)) {
            violations.push(at + 'product-room must not depend on prototype, renderer or compiled output: ' + imp.specifier);
          }
          if (runtime && path !== 'electron/product-room/ipc.ts' &&
              (/^electron(?:\/|$)/.test(spec) || /^electron\/(?:main|ipc|store|product-room\/ipc)(?:\/|$)/.test(target))) {
            violations.push(at + 'only product-room/ipc.ts may depend on Electron at runtime: ' + imp.specifier);
          }
        } else {
          if (qaModule.test(target) || spec === 'node:test' || spec.startsWith('node:test/')) {
            violations.push(at + 'room-a production code must not import QA: ' + imp.specifier);
          }
          if (writeModule.test(target) || /^electron\//.test(target)) {
            violations.push(at + 'room-a must not import executors, authorization or Electron sources: ' + imp.specifier);
          }
          if (/(^|\/)dist-electron\//.test(target) &&
              !(target.startsWith('dist-electron/') && ROOM_BRIDGES.has(target.slice('dist-electron/'.length)))) {
            violations.push(at + 'room-a compiled dependency is not an audited bridge: ' + imp.specifier);
          }
        }
      }
      if (!domain) checkSqliteBoundary(root, file, path, violations);
    }
  }
}

export function checkArchitecture({ repoRoot, trackedFiles } = {}) {
  const root = repoRoot ?? join(dirname(fileURLToPath(import.meta.url)), '..');
  const violations = [];
  const rel = (full) => relative(root, full).replace(/\\/g, '/');

  const checkHeadlessTargetBoundary = (
    fullPath,
    imp,
    label,
    { allowInternalHelpers = false, forbidSwarm = false, forbidWorkstream = false } = {},
  ) => {
    const privateSqlite = imp.specifier === 'node:sqlite' && !rel(fullPath).startsWith('electron/persistence/sqlite/');
    if (/^electron(?:\/|$)/.test(imp.specifier) || privateSqlite) {
      violations.push(`${rel(fullPath)}:${imp.line}: ${label} must not import ${imp.specifier}`);
      return;
    }
    if (/(^|\/)dist-electron(\/|$)/.test(imp.specifier)) {
      violations.push(`${rel(fullPath)}:${imp.line}: ${label} must not import compiled output "${imp.specifier}".`);
      return;
    }
    const target = resolveRepoRelativeTarget(root, fullPath, imp.specifier);
    if (!target) return;
    if (forbidWorkstream && isWorkstreamTarget(target)) {
      violations.push(`${rel(fullPath)}:${imp.line}: ${label} must not import Workstream module "${imp.specifier}" (one-way DAG).`);
    } else if (forbidSwarm && (target === 'electron/swarm' || target.startsWith('electron/swarm/'))) {
      violations.push(`${rel(fullPath)}:${imp.line}: ${label} must not import Swarm module "${imp.specifier}".`);
    } else if (target === 'electron/main' || target === 'electron/ipc' || target.startsWith('electron/ipc/')) {
      violations.push(`${rel(fullPath)}:${imp.line}: ${label} must not import main/IPC module "${imp.specifier}".`);
    } else if (target === 'src' || target.startsWith('src/')) {
      violations.push(`${rel(fullPath)}:${imp.line}: ${label} must not import renderer module "${imp.specifier}".`);
    } else if (!imp.isTypeOnly && target === 'electron/store') {
      violations.push(
        `${rel(fullPath)}:${imp.line}: ${label} must not runtime-import Electron-coupled "${imp.specifier}" (use pure orchestration-settings or \`import type\`).`,
      );
    } else if (target === 'electron/orchestration' || target.startsWith('electron/orchestration/')) {
      const orchTarget = target.slice('electron/orchestration/'.length);
      const allowed = SWARM_ALLOWED_ORCHESTRATION_KERNELS.has(orchTarget) ||
        (allowInternalHelpers && GOLDEN_KERNEL_INTERNAL_HELPERS.has(orchTarget));
      if (!allowed) {
        violations.push(
          `${rel(fullPath)}:${imp.line}: ${label} must not import legacy orchestration module "${imp.specifier}" (only audited Golden Kernel modules are allowed).`,
        );
      }
    }
  };

  // 1. Orchestration sub-service, sub-store, Golden Kernel purity & Strangler boundaries.
  const orchDir = join(root, 'electron', 'orchestration');
  if (existsSync(orchDir)) {
    for (const fullPath of walkSourceFiles(orchDir)) {
      const name = basename(fullPath);
      const orchRelStem = stripModuleExt(relative(orchDir, fullPath).replace(/\\/g, '/'));
      const isGoldenKernel = SWARM_ALLOWED_ORCHESTRATION_KERNELS.has(orchRelStem) || GOLDEN_KERNEL_INTERNAL_HELPERS.has(orchRelStem);
      const text = readFileSync(fullPath, 'utf8');
      const imports = collectImports(fullPath, text);
      for (const imp of imports) {
        if (isGoldenKernel) {
          checkHeadlessTargetBoundary(fullPath, imp, `Golden kernel module "${orchRelStem}"`, {
            allowInternalHelpers: true,
            forbidSwarm: true,
            forbidWorkstream: true,
          });
          continue;
        }
        if (/^electron(?:\/|$)/.test(imp.specifier) || imp.specifier === 'node:sqlite') {
          violations.push(`${rel(fullPath)}:${imp.line}: orchestration must not import ${imp.specifier}`);
        }
        const target = resolveRepoRelativeTarget(root, fullPath, imp.specifier);
        if (target && (target === 'electron/swarm' || target.startsWith('electron/swarm/'))) {
          violations.push(
            `${rel(fullPath)}:${imp.line}: Legacy orchestration module "${name}" must not import Swarm module "${imp.specifier}".`,
          );
        }
        if (target && isWorkstreamTarget(target)) {
          violations.push(
            `${rel(fullPath)}:${imp.line}: Legacy orchestration module "${name}" must not import Workstream module "${imp.specifier}".`,
          );
        }
      }
      if (!ORCHESTRATION_SUB_SERVICES.has(name) && !ORCHESTRATION_SUB_STORES.has(name)) continue;
      const forbidden = ORCHESTRATION_SUB_SERVICES.has(name)
        ? FORBIDDEN_SUB_SERVICE_RUNTIME_IMPORTS
        : FORBIDDEN_SUB_STORE_RUNTIME_IMPORTS;
      const roleLabel = ORCHESTRATION_SUB_SERVICES.has(name) ? 'Sub-service' : 'Sub-store';
      for (const imp of imports) {
        if (!imp.isTypeOnly && forbidden.has(imp.specifier)) {
          violations.push(
            `${rel(fullPath)}:${imp.line}: ${roleLabel} "${name}" must not runtime-import "${imp.specifier}" (use \`import type\` and reach collaborators via its explicit Host/Context interface).`,
          );
        }
      }
    }
  }

  // 1b. Shared headless kernel directories (`electron/agent-drivers/`, `electron/persistence/`, `electron/git/`).
  for (const [subDir, label] of [
    ['agent-drivers', 'Agent driver module'],
    ['persistence', 'Persistence kernel module'],
    ['git', 'Git kernel module'],
    ['project-brain', 'Project Brain module'],
  ]) {
    const dir = join(root, 'electron', subDir);
    if (!existsSync(dir)) continue;
    for (const fullPath of walkSourceFiles(dir)) {
      const text = readFileSync(fullPath, 'utf8');
      for (const imp of collectImports(fullPath, text)) {
        checkHeadlessTargetBoundary(fullPath, imp, label, {
          allowInternalHelpers: true,
          forbidSwarm: true,
          forbidWorkstream: true,
        });
      }
    }
  }

  // 1c. Swarm 2.0 (`electron/swarm/`) boundary checks: headless purity + strict Golden Kernel allowlist.
  const swarmDir = join(root, 'electron', 'swarm');
  if (existsSync(swarmDir)) {
    for (const fullPath of walkSourceFiles(swarmDir)) {
      const text = readFileSync(fullPath, 'utf8');
      for (const imp of collectImports(fullPath, text)) {
        checkHeadlessTargetBoundary(fullPath, imp, 'swarm', {
          allowInternalHelpers: false,
          forbidSwarm: false,
          forbidWorkstream: true,
        });
      }
    }
  }

  // 1c'. Shared sub-agent runtime (`electron/agent-runtime/`): stateless execution primitives used by
  // both Swarm and Workstreams. Golden Kernel allowlist only; never imports either platform.
  const agentRuntimeDir = join(root, 'electron', 'agent-runtime');
  if (existsSync(agentRuntimeDir)) {
    for (const fullPath of walkSourceFiles(agentRuntimeDir)) {
      const text = readFileSync(fullPath, 'utf8');
      for (const imp of collectImports(fullPath, text)) {
        checkHeadlessTargetBoundary(fullPath, imp, 'agent-runtime', {
          allowInternalHelpers: false,
          forbidSwarm: true,
          forbidWorkstream: true,
        });
      }
    }
  }

  // 1d. Workstreams platform (`electron/workstream/`): headless purity + the same Golden Kernel
  // allowlist; it may import `electron/swarm/*` one way (nested Swarm bridge).
  const workstreamDir = join(root, 'electron', 'workstream');
  if (existsSync(workstreamDir)) {
    for (const fullPath of walkSourceFiles(workstreamDir)) {
      const text = readFileSync(fullPath, 'utf8');
      for (const imp of collectImports(fullPath, text)) {
        checkHeadlessTargetBoundary(fullPath, imp, 'workstream', {
          allowInternalHelpers: false,
          forbidSwarm: false,
          forbidWorkstream: false,
        });
      }
    }
  }

  checkProductRoom(root, rel, violations);

  // P0: keep synchronous SQLite and worker implementation details off the main thread.
  for (const tree of ['electron', 'src']) {
    for (const path of walkSourceFiles(join(root, tree))) checkSqliteBoundary(root, path, rel(path), violations);
  }

  // P6: retired JSON stores and importers must not come back, by file, import or name.
  for (const stem of RETIRED_MODULES) {
    for (const ext of ['.ts', '.tsx', '.js', '.mjs', '.cjs']) {
      if (existsSync(join(root, ...`${stem}${ext}`.split('/')))) violations.push(`${stem}${ext}: retired module must stay deleted (P6).`);
    }
  }
  for (const tree of ['electron', 'src']) {
    for (const path of walkSourceFiles(join(root, tree))) {
      for (const imp of collectImports(path, readFileSync(path, 'utf8'))) {
        const target = resolveRepoRelativeTarget(root, path, imp.specifier);
        if (target && RETIRED_MODULES.includes(target)) violations.push(`${rel(path)}:${imp.line}: imports retired module "${imp.specifier}" (P6).`);
      }
      retiredMentions(path, rel(path), violations);
    }
  }

  const manifest = join(root, 'package.json');
  if (existsSync(manifest)) {
    const pkg = JSON.parse(readFileSync(manifest, 'utf8'));
    for (const name of Object.keys({ ...pkg.dependencies, ...pkg.devDependencies, ...pkg.optionalDependencies })) {
      if (['effect', 'tailwindcss', 'node:sqlite'].includes(name) || name.startsWith('@tiptap/') || name.startsWith('@base-ui/')) {
        violations.push(`package.json: prohibited dependency ${name}`);
      }
    }
  }

  // 2. Renderer (`src/`) isolation from `electron/` and Node built-ins.
  const srcDir = join(root, 'src');
  for (const fullPath of walkSourceFiles(srcDir)) {
    const text = readFileSync(fullPath, 'utf8');
    for (const imp of collectImports(fullPath, text)) {
      if (imp.specifier.startsWith('node:')) {
        violations.push(
          `${rel(fullPath)}:${imp.line}: Renderer module must not import Node built-in "${imp.specifier}".`,
        );
      } else if (!imp.isTypeOnly && /(^|\/)(electron|dist-electron)(\/|$)/.test(imp.specifier)) {
        violations.push(
          `${rel(fullPath)}:${imp.line}: Renderer module must not runtime-import main-process module "${imp.specifier}".`,
        );
      }
    }
  }

  // 3. CLI <-> server idempotent action set parity.
  const serverIdempPath = join(root, 'electron', 'orchestration', 'request-idempotency.ts');
  const cliPath = join(root, 'electron', 'orchestration', 'aha-orchestration-cli.cjs');
  if (existsSync(serverIdempPath) && existsSync(cliPath)) {
    const serverSet = extractStringSetLiteral(readFileSync(serverIdempPath, 'utf8'), 'IDEMPOTENT_ORCHESTRATION_ACTIONS');
    const cliSet = extractStringSetLiteral(readFileSync(cliPath, 'utf8'), 'IDEMPOTENT_ACTIONS');
    if (!serverSet || !cliSet) {
      violations.push('Could not parse IDEMPOTENT_ORCHESTRATION_ACTIONS / IDEMPOTENT_ACTIONS sets.');
    } else {
      const missingInCli = [...serverSet].filter((item) => !cliSet.has(item));
      const extraInCli = [...cliSet].filter((item) => !serverSet.has(item));
      if (missingInCli.length > 0 || extraInCli.length > 0) {
        violations.push(
          `CLI IDEMPOTENT_ACTIONS is out of sync with request-idempotency.ts (missingInCli=[${missingInCli.join(', ')}], extraInCli=[${extraInCli.join(', ')}]).`,
        );
      }
    }
  }

  // The Workstream tool definitions the host serves through `_context` must declare exactly WORKSTREAM_TOOL_NAMES.
  const workstreamMcp = join(workstreamDir, 'workstream-tool-defs.ts');
  const workstreamPermissions = join(workstreamDir, 'workstream-permissions.ts');
  if (existsSync(workstreamMcp) || existsSync(workstreamPermissions)) {
    const tools = workstreamToolNames(workstreamMcp, 'WORKSTREAM_TOOL_DEFS');
    const permissions = workstreamToolNames(workstreamPermissions, 'WORKSTREAM_TOOL_NAMES');
    if (!tools || !permissions) {
      violations.push('Workstream MCP requires literal WORKSTREAM_TOOL_DEFS and WORKSTREAM_TOOL_NAMES declarations.');
    } else {
      const missing = [...tools].filter((name) => !permissions.has(name));
      const extra = [...permissions].filter((name) => !tools.has(name));
      if (missing.length || extra.length) {
        violations.push(`Workstream MCP permissions out of sync: missing=[${missing}], extra=[${extra}].`);
      }
    }
  }

  // 4. Tracked Git repository hygiene (no committed scratch test dirs or worktrees).
  let files = trackedFiles;
  if (!files) {
    try {
      const stdout = execFileSync('git', ['ls-files'], {
        cwd: root,
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'ignore'],
        windowsHide: true,
      });
      files = stdout.split(/\r?\n/).filter(Boolean);
    } catch {
      files = [];
    }
  }
  for (const file of files) {
    const normalized = file.replace(/\\/g, '/');
    if (FORBIDDEN_TRACKED_PATH_PATTERNS.some((re) => re.test(normalized))) {
      violations.push(`Tracked path "${normalized}" is a temporary test/worktree artifact and must not be committed.`);
    }
  }

  return { ok: violations.length === 0, violations };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const result = checkArchitecture();
  if (!result.ok) {
    console.error('[check-architecture] Architecture check failed:');
    for (const v of result.violations) {
      console.error(`  - ${v}`);
    }
    process.exit(1);
  }
}
