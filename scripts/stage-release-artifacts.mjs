#!/usr/bin/env node
// Copies distributable installers, blockmaps, macOS update archives, and validated
// electron-updater metadata (.yml) from release/ into release-artifacts/, enforcing
// channel isolation between stable (`latest*.yml`) and testing (`beta*.yml`) channels.

import { resolveUpdateChannel } from './verify-release-version.mjs';
import { createHash } from 'node:crypto';
import { copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const PRIMARY_INSTALLER_RE = /\.(exe|dmg|AppImage)$/i;
const MAC_UPDATE_ZIP_RE = /-mac-[^/\\]+\.zip$/i;
const BLOCKMAP_RE = /\.blockmap$/i;
const UPDATE_METADATA_RE = /^(latest|beta|alpha|rc)((?:-(?:mac|linux))?(?:-(?:x64|arm64|ia32|universal))?)\.yml$/i;
const SEMVER_RE = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/;

function unquoteYamlScalar(raw) {
  const trimmed = raw.trim();
  if (trimmed.length >= 2 && trimmed.startsWith("'") && trimmed.endsWith("'")) {
    return trimmed.slice(1, -1).replace(/''/g, "'");
  }
  if (trimmed.length >= 2 && trimmed.startsWith('"') && trimmed.endsWith('"')) {
    return trimmed.slice(1, -1).replace(/\\"/g, '"').replace(/\\\\/g, '\\');
  }
  return trimmed;
}

/**
 * Parses electron-builder update metadata YAML (`latest.yml`, `latest-mac.yml`,
 * `latest-linux.yml`, `beta*.yml`, etc.) without external dependencies.
 */
export function parseUpdateMetadataYaml(text) {
  const lines = String(text).split(/\r?\n/);
  const result = {
    version: null,
    path: null,
    sha512: null,
    releaseDate: null,
    files: [],
  };

  let inFiles = false;
  let currentFile = null;

  for (const rawLine of lines) {
    const trimmed = rawLine.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;

    const indent = rawLine.length - rawLine.trimStart().length;

    if (indent === 0) {
      inFiles = false;
      currentFile = null;
      const sepIdx = trimmed.indexOf(':');
      if (sepIdx === -1) continue;
      const key = trimmed.slice(0, sepIdx).trim();
      const val = unquoteYamlScalar(trimmed.slice(sepIdx + 1));
      if (key === 'files') {
        inFiles = true;
      } else if (key === 'version' || key === 'path' || key === 'sha512' || key === 'releaseDate') {
        result[key] = val || null;
      }
      continue;
    }

    if (!inFiles) continue;

    if (trimmed.startsWith('- ')) {
      currentFile = {};
      result.files.push(currentFile);
      const rest = trimmed.slice(2).trim();
      const sepIdx = rest.indexOf(':');
      if (sepIdx !== -1) {
        const key = rest.slice(0, sepIdx).trim();
        const val = unquoteYamlScalar(rest.slice(sepIdx + 1));
        if (key === 'size' || key === 'blockMapSize') {
          currentFile[key] = Number(val);
        } else {
          currentFile[key] = val;
        }
      }
      continue;
    }

    if (currentFile) {
      const sepIdx = trimmed.indexOf(':');
      if (sepIdx !== -1) {
        const key = trimmed.slice(0, sepIdx).trim();
        const val = unquoteYamlScalar(trimmed.slice(sepIdx + 1));
        if (key === 'size' || key === 'blockMapSize') {
          currentFile[key] = Number(val);
        } else {
          currentFile[key] = val;
        }
      }
    }
  }

  return result;
}

function sha512Base64(filePath) {
  const hash = createHash('sha512');
  hash.update(readFileSync(filePath));
  return hash.digest('base64');
}

function isDistributableBinary(name) {
  return PRIMARY_INSTALLER_RE.test(name) || MAC_UPDATE_ZIP_RE.test(name) || BLOCKMAP_RE.test(name);
}

function assertSafeAssetFileName(name, context) {
  if (!name || name !== basename(name) || name.includes('..') || name.includes('/') || name.includes('\\')) {
    throw new Error(`Unsafe asset filename "${name}" in ${context}`);
  }
}

export function validateUpdateMetadata({ metadataFileName, metadataText, stagedDir }) {
  const parsed = parseUpdateMetadataYaml(metadataText);
  if (!parsed.version || !SEMVER_RE.test(parsed.version)) {
    throw new Error(`Invalid or missing version in ${metadataFileName}: "${parsed.version ?? ''}"`);
  }

  const references = [];
  if (parsed.files.length > 0) {
    for (const fileEntry of parsed.files) {
      if (!fileEntry.url || !fileEntry.sha512) {
        throw new Error(`Incomplete file entry in ${metadataFileName} (requires url and sha512)`);
      }
      references.push({
        url: fileEntry.url,
        sha512: fileEntry.sha512,
        size: Number.isFinite(fileEntry.size) ? fileEntry.size : null,
      });
    }
  }
  if (parsed.path && parsed.sha512 && !references.some((ref) => ref.url === parsed.path)) {
    references.push({ url: parsed.path, sha512: parsed.sha512, size: null });
  }
  if (references.length === 0) {
    throw new Error(`No artifact entries declared in ${metadataFileName}`);
  }

  for (const ref of references) {
    assertSafeAssetFileName(ref.url, metadataFileName);
    const stagedPath = join(stagedDir, ref.url);
    if (!existsSync(stagedPath)) {
      throw new Error(`Update metadata ${metadataFileName} references missing artifact "${ref.url}"`);
    }
    const stat = statSync(stagedPath);
    if (ref.size !== null && stat.size !== ref.size) {
      throw new Error(
        `Size mismatch for "${ref.url}" in ${metadataFileName}: expected ${ref.size}, actual ${stat.size}`,
      );
    }
    const actualSha512 = sha512Base64(stagedPath);
    if (actualSha512 !== ref.sha512) {
      throw new Error(`SHA-512 mismatch for "${ref.url}" in ${metadataFileName}`);
    }
  }

  return parsed;
}

export function stageReleaseArtifacts({
  releaseDir,
  outputDir,
  isPrerelease,
  requireMetadata = false,
}) {
  if (!existsSync(releaseDir)) {
    throw new Error(`Release output directory not found: ${releaseDir}`);
  }

  rmSync(outputDir, { recursive: true, force: true });
  mkdirSync(outputDir, { recursive: true });

  const allFiles = readdirSync(releaseDir, { withFileTypes: true })
    .filter((entry) => entry.isFile())
    .sort((a, b) => a.name.localeCompare(b.name));

  const binaryEntries = allFiles.filter((entry) => isDistributableBinary(entry.name));
  const metadataEntries = allFiles.filter((entry) => UPDATE_METADATA_RE.test(entry.name));

  const primaryInstallers = binaryEntries.filter((entry) => PRIMARY_INSTALLER_RE.test(entry.name));
  if (primaryInstallers.length === 0) {
    const seen = readdirSync(releaseDir).sort().join(', ') || '(empty)';
    throw new Error(
      `No distributable installer (.exe, .dmg, .AppImage) found in ${releaseDir}. Found: ${seen}`,
    );
  }

  if (requireMetadata && metadataEntries.length === 0) {
    const seen = readdirSync(releaseDir).sort().join(', ') || '(empty)';
    throw new Error(
      `No electron-updater metadata (.yml) found in ${releaseDir}. Found: ${seen}`,
    );
  }

  const stagedMap = new Map();
  for (const entry of binaryEntries) {
    const src = join(releaseDir, entry.name);
    const dest = join(outputDir, entry.name);
    copyFileSync(src, dest);
    stagedMap.set(entry.name, { name: entry.name, size: statSync(dest).size });
  }

  // Validate every emitted metadata file and determine channel isolation.
  const validatedMetadata = [];
  for (const entry of metadataEntries) {
    const src = join(releaseDir, entry.name);
    const text = readFileSync(src, 'utf8');
    const parsed = validateUpdateMetadata({
      metadataFileName: entry.name,
      metadataText: text,
      stagedDir: outputDir,
    });
    const match = UPDATE_METADATA_RE.exec(entry.name);
    validatedMetadata.push({
      name: entry.name,
      channelPrefix: match[1].toLowerCase(),
      platformSuffix: match[2].toLowerCase(),
      text,
      version: parsed.version,
    });
  }

  const effectivePrerelease = typeof isPrerelease === 'boolean'
    ? isPrerelease
    : validatedMetadata.some((m) => m.version.split('+')[0].includes('-'));

  for (const meta of validatedMetadata) resolveUpdateChannel(meta.version, effectivePrerelease);

  const writeMetadataFile = (fileName, text) => {
    const dest = join(outputDir, fileName);
    writeFileSync(dest, text, 'utf8');
    stagedMap.set(fileName, { name: fileName, size: statSync(dest).size });
  };

  if (effectivePrerelease) {
    // Channel isolation: prereleases NEVER emit latest*.yml so stable users are never offered a beta.
    // Only beta.N tags are discoverable by subscribers of the GitHub beta channel.
    const bySuffix = new Map();
    for (const meta of validatedMetadata) {
      if (meta.channelPrefix === 'latest') {
        // A beta build must not publish a builder-generated stable alias.
        if (!bySuffix.has(meta.platformSuffix)) bySuffix.set(meta.platformSuffix, meta);
        continue;
      }
      writeMetadataFile(meta.name, meta.text);
      if (meta.channelPrefix === 'beta' || !bySuffix.has(meta.platformSuffix)) {
        bySuffix.set(meta.platformSuffix, meta);
      }
    }
    for (const [suffix, meta] of bySuffix.entries()) {
      const betaFileName = `beta${suffix}.yml`;
      if (!stagedMap.has(betaFileName)) {
        writeMetadataFile(betaFileName, meta.text);
      }
    }
  } else {
    // Stable release: keep latest*.yml and mirror to beta*.yml so beta-channel users graduate to newer stable builds.
    for (const meta of validatedMetadata) {
      writeMetadataFile(meta.name, meta.text);
      if (meta.channelPrefix === 'latest') {
        const betaMirrorName = `beta${meta.platformSuffix}.yml`;
        if (!validatedMetadata.some((other) => other.name.toLowerCase() === betaMirrorName)) {
          writeMetadataFile(betaMirrorName, meta.text);
        }
      }
    }
  }

  return [...stagedMap.values()].sort((a, b) => a.name.localeCompare(b.name));
}

function formatMiB(bytes) {
  return `${(bytes / (1024 * 1024)).toFixed(2)} MiB`;
}

function parseCliArgs(argv) {
  const positional = [];
  let requireMetadata = false;
  let isPrerelease;
  for (const arg of argv) {
    if (arg === '--require-metadata') requireMetadata = true;
    else if (arg === '--prerelease') isPrerelease = true;
    else if (arg === '--stable') isPrerelease = false;
    else positional.push(arg);
  }
  if (isPrerelease === undefined && process.env.RELEASE_IS_PRERELEASE !== undefined && process.env.RELEASE_IS_PRERELEASE !== '') {
    isPrerelease = process.env.RELEASE_IS_PRERELEASE.trim().toLowerCase() === 'true';
  }
  return { positional, requireMetadata, isPrerelease };
}

function main() {
  const here = dirname(fileURLToPath(import.meta.url));
  const repoRoot = join(here, '..');
  const { positional, requireMetadata, isPrerelease } = parseCliArgs(process.argv.slice(2));
  const releaseDir = resolve(positional[0] ?? join(repoRoot, 'release'));
  const outputDir = resolve(positional[1] ?? join(repoRoot, 'release-artifacts'));

  const staged = stageReleaseArtifacts({ releaseDir, outputDir, isPrerelease, requireMetadata });
  console.log(`[stage-release] staged ${staged.length} file(s) into ${outputDir}:`);
  for (const file of staged) {
    console.log(`  - ${file.name} (${formatMiB(file.size)})`);
  }
}

const isMain = process.argv[1]
  && pathToFileURL(resolve(process.argv[1])).href === import.meta.url;

if (isMain) {
  try {
    main();
  } catch (error) {
    console.error(`[stage-release] ${error instanceof Error ? error.message : String(error)}`);
    process.exit(1);
  }
}
