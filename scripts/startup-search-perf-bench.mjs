import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { performance } from 'node:perf_hooks';
import { fileURLToPath, pathToFileURL } from 'node:url';

const ROOT = resolve(fileURLToPath(new URL('..', import.meta.url)));
const BASELINE_ROOT = process.argv[2]
  ? resolve(process.argv[2])
  : resolve(ROOT, '../perf-phase2');

function median(values) {
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.floor(sorted.length / 2)];
}

function p95(values) {
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * 0.95))];
}

function round(n, digits = 2) {
  return Number(n.toFixed(digits));
}

function pctDelta(before, after) {
  if (!before) return 0;
  return round(((after - before) / before) * 100, 1);
}

// ---------------------------------------------------------------------------
// 1. Renderer Bundle Split Comparison (Baseline dist/ vs Current dist/)
// ---------------------------------------------------------------------------
function collectStaticGraph(distDir, entryFile) {
  const assetsDir = join(distDir, 'assets');
  const visited = new Set();
  const queue = [entryFile];
  while (queue.length) {
    const file = queue.shift();
    if (visited.has(file)) continue;
    const full = join(assetsDir, file);
    if (!existsSync(full)) continue;
    visited.add(file);
    const content = readFileSync(full, 'utf8');
    for (const match of content.matchAll(/from"\.\/([^"]+\.js)"/g)) {
      if (!visited.has(match[1])) queue.push(match[1]);
    }
  }
  return [...visited].map((name) => ({
    name,
    bytes: statSync(join(assetsDir, name)).size,
  }));
}

function inspectRendererBundle(distDir) {
  const html = readFileSync(join(distDir, 'index.html'), 'utf8');
  const assetsDir = join(distDir, 'assets');
  const entryJs = html.match(/src="\.\/assets\/([^"]+\.js)"/)?.[1];
  const entryCss = html.match(/href="\.\/assets\/([^"]+\.css)"/)?.[1];
  assert.ok(entryJs, `missing entry js in ${distDir}/index.html`);

  const allFiles = readdirSync(assetsDir);
  const entryGraph = collectStaticGraph(distDir, entryJs);
  const appChunk = allFiles.find((f) => /^App-[^.]+\.js$/.test(f));
  const settingsChunk = allFiles.find((f) => /^SettingsWindow-[^.]+\.js$/.test(f));

  const mainGraphMap = new Map(entryGraph.map((item) => [item.name, item.bytes]));
  if (appChunk) {
    for (const item of collectStaticGraph(distDir, appChunk)) mainGraphMap.set(item.name, item.bytes);
  }
  const settingsGraphMap = new Map(entryGraph.map((item) => [item.name, item.bytes]));
  if (settingsChunk) {
    for (const item of collectStaticGraph(distDir, settingsChunk)) settingsGraphMap.set(item.name, item.bytes);
  }

  const appCss = allFiles.find((f) => /^App-[^.]+\.css$/.test(f));
  const settingsCss = allFiles.find((f) => /^settings-window-[^.]+\.css$/.test(f));

  const sumKB = (iter) => round([...iter].reduce((a, b) => a + b, 0) / 1024, 1);

  const lazyChunks = allFiles
    .filter((f) => /^(WorkspaceRightPanel|LocalToolsPage|settings-window|ActivityCenter|QuickStartView|AgentModelEditor|QuickJumpPalette|StageAgentView|workspace-right-panel|NewConversationModal|GitDeliveryBars|ProfileSearchDialog|SessionHistoryPanel|local-tools-store|EmbeddedSettingsView|SettingsWindow|StagePreviewTab)-[^.]+\.js$/.test(f))
    .map((name) => ({ name, kb: round(statSync(join(assetsDir, name)).size / 1024, 1) }))
    .sort((a, b) => b.kb - a.kb);

  const lazyCssChunks = allFiles
    .filter((f) => /^(workspace-right-panel|settings-window|ActivityCenter|WorkspaceRightPanel|QuickStartView|AgentModelEditor|ProfileSearchDialog)-[^.]+\.css$/.test(f))
    .map((name) => ({ name, kb: round(statSync(join(assetsDir, name)).size / 1024, 1) }))
    .sort((a, b) => b.kb - a.kb);

  return {
    entryJsName: entryJs,
    entryJsKB: round(statSync(join(assetsDir, entryJs)).size / 1024, 1),
    mainFirstPaintJsKB: sumKB(mainGraphMap.values()),
    mainFirstPaintCssKB: round(
      ((entryCss ? statSync(join(assetsDir, entryCss)).size : 0) +
        (appCss ? statSync(join(assetsDir, appCss)).size : 0)) / 1024,
      1,
    ),
    settingsWindowJsKB: sumKB(settingsGraphMap.values()),
    settingsWindowCssKB: round(
      ((entryCss ? statSync(join(assetsDir, entryCss)).size : 0) +
        (settingsCss ? statSync(join(assetsDir, settingsCss)).size : 0)) / 1024,
      1,
    ),
    lazyDeferredJsTotalKB: round(lazyChunks.reduce((a, b) => a + b.kb, 0), 1),
    lazyDeferredCssTotalKB: round(lazyCssChunks.reduce((a, b) => a + b.kb, 0), 1),
    lazyChunks,
    lazyCssChunks,
  };
}

// ---------------------------------------------------------------------------
// 2. WorkspaceFileSearch Multi-Worktree Benchmark (4 real Git repos, 40 alternating queries)
// ---------------------------------------------------------------------------
async function benchWorkspaceFileSearch() {
  const sandbox = mkdtempSync(join(tmpdir(), 'aha-file-search-bench-'));
  try {
    const repos = [];
    for (let r = 0; r < 4; r++) {
      const repoDir = join(sandbox, `worktree-${r}`);
      mkdirSync(join(repoDir, 'src', 'components'), { recursive: true });
      mkdirSync(join(repoDir, 'src', 'lib'), { recursive: true });
      mkdirSync(join(repoDir, 'tests'), { recursive: true });
      for (let i = 0; i < 40; i++) {
        writeFileSync(join(repoDir, 'src', 'components', `Widget${r}_${i}.tsx`), `export const w = ${i};\n`);
        writeFileSync(join(repoDir, 'src', 'lib', `helper${r}_${i}.ts`), `export const h = ${i};\n`);
        writeFileSync(join(repoDir, 'tests', `spec${r}_${i}.test.mjs`), `// test ${i}\n`);
      }
      execFileSync('git', ['init', '-q'], { cwd: repoDir, windowsHide: true });
      execFileSync('git', ['add', '.'], { cwd: repoDir, windowsHide: true });
      repos.push(repoDir);
    }

    const baselineMod = await import(
      pathToFileURL(join(BASELINE_ROOT, 'dist-electron/agent-drivers/workspace-file-search.js')).href
    );
    const currentMod = await import(
      pathToFileURL(join(ROOT, 'dist-electron/agent-drivers/workspace-file-search.js')).href
    );

    const runSeries = async (SearchCtor, queriesPerRepo = 10) => {
      const searcher = new SearchCtor();
      const t0 = performance.now();
      let totalHits = 0;
      for (let round = 0; round < queriesPerRepo; round++) {
        for (let r = 0; r < repos.length; r++) {
          const matches = await searcher.search(repos[r], `Widget${r}_1`);
          totalHits += matches.length;
        }
      }
      const elapsedMs = performance.now() - t0;
      searcher.dispose?.();
      return { elapsedMs, totalHits };
    };

    await runSeries(baselineMod.WorkspaceFileSearch, 1);
    await runSeries(currentMod.WorkspaceFileSearch, 1);

    const baselineMs = [];
    const currentMs = [];
    const rounds = 7;
    for (let i = 0; i < rounds; i++) {
      if (i % 2 === 0) {
        const b = await runSeries(baselineMod.WorkspaceFileSearch, 10);
        const c = await runSeries(currentMod.WorkspaceFileSearch, 10);
        assert.equal(b.totalHits, c.totalHits);
        baselineMs.push(b.elapsedMs);
        currentMs.push(c.elapsedMs);
      } else {
        const c = await runSeries(currentMod.WorkspaceFileSearch, 10);
        const b = await runSeries(baselineMod.WorkspaceFileSearch, 10);
        assert.equal(b.totalHits, c.totalHits);
        currentMs.push(c.elapsedMs);
        baselineMs.push(b.elapsedMs);
      }
    }

    // Verify invalidation picks up a brand new file immediately.
    const live = new currentMod.WorkspaceFileSearch();
    const beforeNew = await live.search(repos[0], 'brand-new-file');
    assert.equal(beforeNew.length, 0);
    writeFileSync(join(repos[0], 'src', 'brand-new-file.ts'), 'export const fresh = true;\n');
    const stillCached = await live.search(repos[0], 'brand-new-file');
    assert.equal(stillCached.length, 0);
    live.invalidate(repos[0]);
    const afterInvalidate = await live.search(repos[0], 'brand-new-file');
    assert.equal(afterInvalidate.length, 1);
    assert.equal(afterInvalidate[0].path, 'src/brand-new-file.ts');
    live.dispose();

    const baseMed = median(baselineMs);
    const currMed = median(currentMs);
    return {
      worktrees: repos.length,
      filesPerWorktree: 120,
      alternatingQueries: 40,
      rounds,
      baselineMedianMs: round(baseMed, 1),
      baselineP95Ms: round(p95(baselineMs), 1),
      currentMedianMs: round(currMed, 1),
      currentP95Ms: round(p95(currentMs), 1),
      speedupX: round(baseMed / Math.max(0.01, currMed), 2),
      deltaPct: pctDelta(baseMed, currMed),
      invalidationVerified: true,
    };
  } finally {
    rmSync(sandbox, { recursive: true, force: true });
  }
}

const currentBundle = inspectRendererBundle(join(ROOT, 'dist'));
const baselineBundle = existsSync(join(BASELINE_ROOT, 'dist/index.html'))
  ? inspectRendererBundle(join(BASELINE_ROOT, 'dist'))
  : null;
const fileSearch = await benchWorkspaceFileSearch();

const report = {
  rendererBundle: {
    baseline: baselineBundle,
    current: currentBundle,
    comparison: baselineBundle ? {
      entryJsDeltaPct: pctDelta(baselineBundle.entryJsKB, currentBundle.entryJsKB),
      mainFirstPaintJsDeltaPct: pctDelta(baselineBundle.mainFirstPaintJsKB, currentBundle.mainFirstPaintJsKB),
      mainFirstPaintCssDeltaPct: pctDelta(baselineBundle.mainFirstPaintCssKB, currentBundle.mainFirstPaintCssKB),
      settingsWindowJsDeltaPct: pctDelta(baselineBundle.settingsWindowJsKB, currentBundle.settingsWindowJsKB),
      settingsWindowCssDeltaPct: pctDelta(baselineBundle.settingsWindowCssKB, currentBundle.settingsWindowCssKB),
    } : null,
  },
  workspaceFileSearch: fileSearch,
};

console.log(JSON.stringify(report, null, 2));
