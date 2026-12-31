/**
 * Versions of the text being optimized: a map with fixed keys, stored once per content under its digest.
 *
 * Ported from AutoSaddler V3 (`cdaab12`) `src/autosaddler/v3/harness/component_map.py`. MIT License,
 * Copyright (c) 2026. Candidate IDs are computed the same way, so the same text has the same ID in both. The line
 * counts in a change summary come from a plain longest-common-subsequence diff rather than Python's `difflib.ndiff`.
 */
import fs from 'node:fs';
import path from 'node:path';
import { canonicalJson, compareCodePoints, ContractError, hexOf, isObject, sha256Digest } from './records.mjs';

export class ComponentMap {
  constructor({ baseline, storeRoot, validator = () => {} }) {
    this.baseline = checkedComponents(baseline);
    this.keys = Object.keys(this.baseline).sort(compareCodePoints);
    if (!this.keys.length) throw new ContractError('Component-map baseline cannot be empty');
    this.storeRoot = path.resolve(storeRoot);
    this.validator = validator;
    this.validate(this.baseline);
  }

  seed() {
    return this.publish(this.baseline, [], null);
  }

  /** Applies a proposed change to `parent` and returns the new candidate, or throws a ContractError. */
  mutate(parent, updates) {
    if (!isObject(updates)) {
      throw new ContractError("Component mutation output 'updates' must be an object", 'TypeError');
    }
    const parentComponents = this.load(parent.candidate_id);
    const child = { ...parentComponents, ...this.checkedUpdates(updates) };
    this.validate(child);
    if (canonicalJson(child) === canonicalJson(parentComponents)) {
      throw new ContractError('Candidate mutation must change at least one component');
    }
    return this.publish(child, [parent.candidate_id], componentDiff(parentComponents, child));
  }

  compose(plan) {
    if (!plan.parents.length) throw new ContractError('Composition requires at least one parent');
    const sources = new Map(plan.parents.map((id) => [id, this.load(id)]));
    const first = sources.get(plan.parents[0]);
    const child = { ...first };
    for (const [component, sourceId] of Object.entries(plan.selections)) {
      if (!this.keys.includes(component)) throw new ContractError(`Unknown component in composition: ${component}`);
      if (!sources.has(sourceId)) {
        throw new ContractError(`Composition source is not a declared parent: ${sourceId}`);
      }
      child[component] = sources.get(sourceId)[component];
    }
    this.validate(child);
    if (canonicalJson(child) === canonicalJson(first)) {
      throw new ContractError('Composition must change at least one component');
    }
    return this.publish(child, plan.parents, componentDiff(first, child, ['composition']));
  }

  load(candidateId) {
    const file = path.join(this.storeRoot, hexOf(candidateId), 'candidate.json');
    if (!fs.existsSync(file)) {
      throw new ContractError(`Unknown component candidate: ${candidateId}`, 'FileNotFoundError');
    }
    const components = checkedComponents(JSON.parse(fs.readFileSync(file, 'utf8')));
    if (sha256Digest(canonicalJson(components)) !== candidateId) {
      throw new Error(`Component candidate digest mismatch: ${candidateId}`);
    }
    this.checkKeys(components);
    return components;
  }

  checkedUpdates(updates) {
    const unknown = Object.keys(updates)
      .filter((key) => !this.keys.includes(key))
      .sort(compareCodePoints);
    if (unknown.length) {
      throw new ContractError(
        `Mutation contains components outside the frozen schema: [${unknown.map((key) => `'${key}'`).join(', ')}]`,
      );
    }
    return checkedComponents(updates);
  }

  checkKeys(components) {
    if (Object.keys(components).sort(compareCodePoints).join('\0') !== this.keys.join('\0')) {
      throw new ContractError(`Candidate component schema changed; expected ${this.keys.join(', ')}`);
    }
  }

  validate(components) {
    this.checkKeys(components);
    this.validator(components);
  }

  publish(components, parentIds, change) {
    const text = canonicalJson(components);
    const candidateId = sha256Digest(text);
    const directory = path.join(this.storeRoot, hexOf(candidateId));
    const file = path.join(directory, 'candidate.json');
    if (!fs.existsSync(file)) {
      fs.mkdirSync(directory, { recursive: true });
      const partial = `${file}.tmp`;
      fs.writeFileSync(partial, `${text}\n`);
      fs.renameSync(partial, file);
    }
    return {
      candidate_id: candidateId,
      parent_ids: [...parentIds],
      space: 'component-map',
      artifact: {
        uri: `candidates/${hexOf(candidateId)}/candidate.json`,
        kind: 'component-map',
        sha256: candidateId,
        bytes: Buffer.byteLength(`${text}\n`),
      },
      change,
    };
  }
}

function checkedComponents(value) {
  if (!isObject(value)) throw new ContractError('Components must be an object', 'TypeError');
  for (const [component, text] of Object.entries(value)) {
    if (!component) throw new ContractError('Component IDs must be non-empty strings');
    if (typeof text !== 'string' || !text.trim()) {
      throw new ContractError(`Component text must be non-empty: ${component}`);
    }
  }
  return { ...value };
}

function componentDiff(parent, child, labels = []) {
  const changed = Object.keys(parent)
    .filter((component) => parent[component] !== child[component])
    .sort(compareCodePoints);
  let added = 0;
  let removed = 0;
  for (const component of changed) {
    const before = lines(parent[component]);
    const after = lines(child[component]);
    const kept = commonLines(before, after);
    added += after.length - kept;
    removed += before.length - kept;
  }
  return { changed_units: changed, added, removed, labels, diff: null };
}

const lines = (text) => text.replace(/\r?\n$/, '').split(/\r?\n/);

function commonLines(before, after) {
  let row = new Array(after.length + 1).fill(0);
  for (const line of before) {
    const next = [0];
    for (let index = 0; index < after.length; index++) {
      next.push(line === after[index] ? row[index] + 1 : Math.max(row[index + 1], next[index]));
    }
    row = next;
  }
  return row.at(-1);
}
