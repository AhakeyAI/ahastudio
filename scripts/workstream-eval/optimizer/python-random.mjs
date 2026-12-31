/**
 * The part of Python's `random` that AutoSaddler's batch sampler uses: `random.Random("<text>").shuffle(list)`.
 *
 * A seeded run must draw the same training batches as AutoSaddler V3 draws, so this follows CPython exactly: MT19937
 * (Matsumoto and Nishimura's reference algorithm), `init_by_array` seeding from the text plus its SHA-512, and the
 * rejection-sampled `_randbelow` behind `shuffle`.
 */
import { createHash } from 'node:crypto';

const N = 624;
const M = 397;

function initGenrand(seed) {
  const state = new Uint32Array(N);
  state[0] = seed;
  for (let index = 1; index < N; index++) {
    const previous = state[index - 1] ^ (state[index - 1] >>> 30);
    state[index] = Math.imul(1812433253, previous) + index;
  }
  return state;
}

function initByArray(key) {
  const state = initGenrand(19650218);
  let i = 1;
  let j = 0;
  const mix = (factor) => Math.imul(state[i - 1] ^ (state[i - 1] >>> 30), factor);
  const advance = () => {
    i++;
    if (i >= N) {
      state[0] = state[N - 1];
      i = 1;
    }
  };
  for (let k = Math.max(N, key.length); k; k--) {
    state[i] = (state[i] ^ mix(1664525)) + key[j] + j;
    j = (j + 1) % key.length;
    advance();
  }
  for (let k = N - 1; k; k--) {
    state[i] = (state[i] ^ mix(1566083941)) - i;
    advance();
  }
  state[0] = 0x80000000;
  return state;
}

/** A text seed is the integer made of the UTF-8 bytes followed by their SHA-512, as 32-bit words, lowest first. */
function seedWords(text) {
  const bytes = Buffer.from(text, 'utf8');
  const seed = Buffer.concat([bytes, createHash('sha512').update(bytes).digest()]).reverse();
  const words = [];
  for (let offset = 0; offset < seed.length; offset += 4) {
    const chunk = Buffer.alloc(4);
    seed.copy(chunk, 0, offset, Math.min(offset + 4, seed.length));
    words.push(chunk.readUInt32LE(0));
  }
  while (words.length > 1 && words.at(-1) === 0) words.pop();
  return words;
}

export class PythonRandom {
  constructor(text) {
    this.state = initByArray(seedWords(text));
    this.index = N;
  }

  next32() {
    if (this.index >= N) {
      const state = this.state;
      for (let k = 0; k < N; k++) {
        const y = (state[k] & 0x80000000) | (state[(k + 1) % N] & 0x7fffffff);
        state[k] = state[(k + M) % N] ^ (y >>> 1) ^ (y & 1 ? 0x9908b0df : 0);
      }
      this.index = 0;
    }
    let y = this.state[this.index++];
    y ^= y >>> 11;
    y ^= (y << 7) & 0x9d2c5680;
    y ^= (y << 15) & 0xefc60000;
    y ^= y >>> 18;
    return y >>> 0;
  }

  below(limit) {
    const bits = 32 - Math.clz32(limit);
    let value = this.next32() >>> (32 - bits);
    while (value >= limit) value = this.next32() >>> (32 - bits);
    return value;
  }

  shuffle(items) {
    for (let index = items.length - 1; index > 0; index--) {
      const other = this.below(index + 1);
      [items[index], items[other]] = [items[other], items[index]];
    }
    return items;
  }
}
