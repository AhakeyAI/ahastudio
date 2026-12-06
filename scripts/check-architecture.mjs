#!/usr/bin/env node
// Architectural boundary & repo hygiene checks for AhaStudio.
// Enforces sub-service / sub-store type-only boundaries, renderer/main separation,
// CLI-vs-router idempotent action parity, and tracked repository cleanliness.

import { execFileSync } from 'node:child_process';
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import ts from 'typescript';

const ORCHESTRATION_SUB_SERVICES = new Set([
  'board-service.ts',
  'review-service.ts',
  'integration-service.ts',
  'delegation-service.ts',
  'worker-lifecycle-service.ts',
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
]);

const FORBIDDEN_SUB_STORE_RUNTIME_IMPORTS = new Set([
  './orchestration-store.js',
  './orchestration-store.ts',
  './orchestration-service.js',
  './orchestration-service.ts',
]);

const FORBIDDEN_TRACKED_PATH_PATTERNS = [
  /^\.codex-pilot-test-[^/]+(\/|$)/,
  /(^|\/)\.aha-worktrees(\/|$)/,
  /\.aha-worktrees\//,
];

function walkTsFiles(dirPath) {
  if (!existsSync(dirPath)) return [];
  const results = [];
  for (const entry of readdirSync(dirPath)) {
    const full = join(dirPath, entry);
    const stat = statSync(full);
    if (stat.isDirectory()) {
      results.push(...walkTsFiles(full));
    } else if (/\.(ts|tsx|mts|cts)$/.test(entry) && !entry.endsWith('.d.ts')) {
      results.push(full);
    }
  }
  return results;
}

/**
 * Extracts module imports from a TypeScript source file, distinguishing pure type-only
 * imports (`import type ...` or `import { type A, type B }`) from runtime value imports.
 */
export function collectImports(filePath, sourceText) {
  const sf = ts.createSourceFile(
    filePath,
    sourceText,
    ts.ScriptTarget.Latest,
    true,
    filePath.endsWith('.tsx') ? ts.ScriptKind.TSX : ts.ScriptKind.TS,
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

export function checkArchitecture({ repoRoot, trackedFiles } = {}) {
  const root = repoRoot ?? join(dirname(fileURLToPath(import.meta.url)), '..');
  const violations = [];
  const rel = (full) => relative(root, full).replace(/\\/g, '/');

  // 1. Orchestration sub-service & sub-store runtime import boundaries.
  const orchDir = join(root, 'electron', 'orchestration');
  if (existsSync(orchDir)) {
    for (const name of readdirSync(orchDir)) {
      if (!ORCHESTRATION_SUB_SERVICES.has(name) && !ORCHESTRATION_SUB_STORES.has(name)) continue;
      const fullPath = join(orchDir, name);
      if (!existsSync(fullPath)) continue;
      const text = readFileSync(fullPath, 'utf8');
      const imports = collectImports(fullPath, text);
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

  // 2. Renderer (`src/`) isolation from `electron/` and Node built-ins.
  const srcDir = join(root, 'src');
  // One pure implementation keeps xterm cell widths identical in the renderer and daemon.
  const unicodeProvider = resolve(root, 'electron/shared/terminal/appearance/terminal-unicode-provider');
  const unicodeSource = unicodeProvider + '.ts';
  if (existsSync(unicodeSource) && collectImports(unicodeSource, readFileSync(unicodeSource, 'utf8')).some(imp => !imp.isTypeOnly)) {
    violations.push('The shared terminal Unicode provider must have no runtime imports.');
  }
  for (const fullPath of walkTsFiles(srcDir)) {
    const text = readFileSync(fullPath, 'utf8');
    for (const imp of collectImports(fullPath, text)) {
      if (imp.specifier.startsWith('node:')) {
        violations.push(
          `${rel(fullPath)}:${imp.line}: Renderer module must not import Node built-in "${imp.specifier}".`,
        );
      } else if (!imp.isTypeOnly && /(^|\/)(electron|dist-electron)(\/|$)/.test(imp.specifier) &&
          resolve(dirname(fullPath), imp.specifier) !== unicodeProvider) {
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
