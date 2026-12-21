import assert from 'node:assert/strict';
import test from 'node:test';

import {
  MAX_PARTIAL_ESCAPE_TAIL_LENGTH,
  advancePartialEscapeTail,
  advanceTerminalEscapeBoundary,
  extractPartialEscapeTail,
  openEscapeContinuationLength,
  skipOpenEscapeContinuation,
} from '../dist-electron/shared/terminal/protocol/escape/terminal-partial-escape-tail.js';
import '../dist-electron/terminal-daemon/emulation/xterm-env-polyfill.js';
import xtermHeadless from '@xterm/headless';
import { SerializeAddon } from '@xterm/addon-serialize';
import { resizeLikeOwnPty } from '../dist-electron/terminal-daemon/emulation/conpty-reflow-viewport.js';
import { parseFileUriPath, parseFileUriPathParts } from '../dist-electron/terminal-daemon/emulation/osc7-file-uri.js';
import { extractLastOsc7Uri, extractOscScanTail, scanOsc7Uris } from '../dist-electron/terminal-daemon/emulation/osc7-uri-extraction.js';
import { buildRehydrateSequences } from '../dist-electron/terminal-daemon/emulation/terminal-mode-rehydrate-sequences.js';
import { readTerminalModes, trackModifyOtherKeys } from '../dist-electron/terminal-daemon/emulation/headless-emulator-modes.js';
import { buildFrameRestoreSnapshotFields } from '../dist-electron/terminal-daemon/emulation/terminal-frame-restore-sequences.js';

const { Terminal } = xtermHeadless;
const ESC = '\x1b';
const BS = String.fromCharCode(92);
const ST = ESC + BS;

function writeSync(terminal, data) {
  terminal._core.writeSync(data);
}

function makeTerminal(options = {}) {
  const terminal = new Terminal({
    cols: options.cols ?? 20,
    rows: options.rows ?? 6,
    scrollback: 1000,
    allowProposedApi: true,
    logLevel: 'off',
    windowsPty: options.windowsPty ?? { backend: 'conpty', buildNumber: 22621 },
  });
  return terminal;
}

function viewportRow(terminal, row) {
  return terminal.buffer.active.getLine(terminal.buffer.active.baseY + row).translateToString(true);
}

function bufferDump(terminal) {
  const buffer = terminal.buffer.active;
  const rows = [];
  for (let i = 0; i < buffer.length; i++) {
    const line = buffer.getLine(i);
    rows.push(line ? `${line.translateToString(true)}${line.isWrapped ? '↩' : ''}` : '<missing>');
  }
  return { type: buffer.type, length: buffer.length, baseY: buffer.baseY, cursorX: buffer.cursorX, cursorY: buffer.cursorY, rows };
}

function fillReflowScreen(terminal) {
  writeSync(terminal, 'old1\r\nold2\r\nold3\r\nold4\r\nold5\r\nold6\r\nold7\r\nold8\r\n');
  writeSync(terminal, 'ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789\r\n');
  writeSync(terminal, 'tail1\r\ntail2\r\ntail3');
}

test('partial escape tail extraction is a fold at every split point', () => {
  const corpus = [
    'plain text without escapes',
    'pre\x1b[38;5;120mpost',
    'abc\x1b[38;5',
    'osc\x1b]0;title',
    `osc\x1b]0;title${ESC}`,
    `osc\x1b]0;title${ST}post`,
    'dcs\x1bPq123456',
    'intermediate\x1b(B',
    'csi-can\x1b[12\x18tail',
    'osc-sub\x1b]0;x\x1atail',
    'restart\x1b[12\x1b[38;5',
    `nested\x1b]0;title\x1b[31m`,
  ];
  for (const stream of corpus) {
    for (let split = 0; split <= stream.length; split++) {
      const a = stream.slice(0, split);
      const b = stream.slice(split);
      assert.equal(
        extractPartialEscapeTail(extractPartialEscapeTail(a) + b),
        extractPartialEscapeTail(stream),
        `split ${split} of ${JSON.stringify(stream)}`,
      );
    }
  }
  const stream = `aa\x1b]0;title${ST}zz\x1b[38;5`;
  for (let first = 0; first <= stream.length; first++) {
    for (let second = first; second <= stream.length; second++) {
      const folded = extractPartialEscapeTail(
        extractPartialEscapeTail(extractPartialEscapeTail(stream.slice(0, first)) + stream.slice(first, second)) + stream.slice(second),
      );
      assert.equal(folded, extractPartialEscapeTail(stream));
    }
  }
});

test('partial escape tail pins terminated, interrupted and restarted sequences', () => {
  const cases = [
    ['abc\x1b[38;5', '\x1b[38;5'],
    ['a\x1b[31mb', ''],
    ['x\x1b]0;tit', '\x1b]0;tit'],
    ['x\x1b]0;tit\x07', ''],
    [`x\x1b]0;tit${ST}`, ''],
    ['\x1b]0;t\x1b', '\x1b'],
    ['\x1bPq12', '\x1bPq12'],
    ['\x1b[12\x18', ''],
    ['\x1b]0;x\x1a', ''],
    ['\x1b(\x18', ''],
    ['\x1b[12\x1b[3', '\x1b[3'],
  ];
  for (const [input, expected] of cases) {
    assert.equal(extractPartialEscapeTail(input), expected, JSON.stringify(input));
  }
});

test('incremental partial escape tail completes chunks, caps unterminated strings and fast-paths plain text', () => {
  assert.equal(advancePartialEscapeTail(advancePartialEscapeTail('', 'a\x1b[3'), '1m'), '');
  assert.equal(MAX_PARTIAL_ESCAPE_TAIL_LENGTH, 4096);
  const keptInput = '\x1b]0;' + 'x'.repeat(MAX_PARTIAL_ESCAPE_TAIL_LENGTH - 4);
  const droppedInput = '\x1b]0;' + 'x'.repeat(MAX_PARTIAL_ESCAPE_TAIL_LENGTH - 3);
  assert.equal(keptInput.length, 4096);
  assert.equal(droppedInput.length, 4097);
  assert.equal(advancePartialEscapeTail('', keptInput), keptInput);
  assert.equal(advancePartialEscapeTail('', droppedInput), '');
  assert.equal(advancePartialEscapeTail('', 'plain output without escapes'), '');
});

test('terminal escape boundary state is constant-size and continuation skipping consumes exactly the open sequence', () => {
  const boundaryCases = [
    [['', 'plain'], ''],
    [['', 'a\x1b[38;5'], '\x1b['],
    [['\x1b[', ';2m'], ''],
    [['', '\x1b]0;long title'], '\x1b]'],
    [['\x1b]', 'more\x07'], ''],
    [['', '\x1bPabc'], '\x1bP'],
    [['', '\x1b('], '\x1b '],
    [['\x1b]', 'x\x1b'], '\x1b'],
  ];
  for (const [[state, chunk], expected] of boundaryCases) {
    assert.equal(advanceTerminalEscapeBoundary(state, chunk), expected);
  }

  assert.equal(openEscapeContinuationLength('\x1b[', '38;5mrest'), 5);
  assert.deepEqual(skipOpenEscapeContinuation('\x1b[', '38;5mrest'), { rest: 'rest', stillOpen: '' });
  assert.equal(openEscapeContinuationLength('\x1b[', '38;5'), -1);
  assert.deepEqual(skipOpenEscapeContinuation('\x1b[', '38;5'), { rest: '', stillOpen: '\x1b[' });
  assert.equal(openEscapeContinuationLength('\x1b]', 'abc\x07rest'), 4);
  assert.deepEqual(skipOpenEscapeContinuation('\x1b]', 'abc\x07rest'), { rest: 'rest', stillOpen: '' });
  assert.equal(openEscapeContinuationLength('\x1b]', 'abc\x1bX'), 3);
  assert.deepEqual(skipOpenEscapeContinuation('\x1b]', 'abc\x1bX'), { rest: '\x1bX', stillOpen: '' });
  assert.equal(openEscapeContinuationLength('\x1bP', `abc${ST}rest`), 5);
  assert.deepEqual(skipOpenEscapeContinuation('\x1bP', `abc${ST}rest`), { rest: 'rest', stillOpen: '' });
});

test('ConPTY widening keeps the viewport top row while plain xterm resize pulls scrollback', (t) => {
  const terminals = [];
  t.after(() => { for (const terminal of terminals) terminal.dispose(); });
  const conpty = makeTerminal();
  const control = makeTerminal();
  const nonConpty = makeTerminal({ windowsPty: {} });
  const nonConptyControl = makeTerminal({ windowsPty: {} });
  terminals.push(conpty, control, nonConpty, nonConptyControl);
  for (const terminal of terminals) fillReflowScreen(terminal);

  assert.deepEqual([0, 1, 2, 3, 4, 5].map((row) => viewportRow(conpty, row)), [
    'old8',
    'ABCDEFGHIJKLMNOPQRST',
    'UVWXYZ0123456789',
    'tail1',
    'tail2',
    'tail3',
  ]);
  const scrollbackBefore = [];
  for (let i = 0; i < conpty.buffer.active.baseY; i++) scrollbackBefore.push(conpty.buffer.active.getLine(i).translateToString(true));

  resizeLikeOwnPty(conpty, 40, 6, (data) => conpty._core.writeSync(data));
  control.resize(40, 6);
  resizeLikeOwnPty(nonConpty, 40, 6, (data) => nonConpty._core.writeSync(data));
  nonConptyControl.resize(40, 6);

  assert.deepEqual([0, 1, 2, 3, 4, 5].map((row) => viewportRow(conpty, row)), [
    'old8',
    'ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789',
    'tail1',
    'tail2',
    'tail3',
    '',
  ]);
  assert.deepEqual([0, 1, 2, 3, 4, 5].map((row) => viewportRow(control, row)), [
    'old7',
    'old8',
    'ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789',
    'tail1',
    'tail2',
    'tail3',
  ]);
  const scrollbackAfter = [];
  for (let i = 0; i < conpty.buffer.active.baseY; i++) scrollbackAfter.push(conpty.buffer.active.getLine(i).translateToString(true));
  assert.deepEqual(scrollbackAfter, scrollbackBefore);
  assert.notEqual(viewportRow(conpty, 0), viewportRow(control, 0));
  assert.deepEqual(bufferDump(nonConpty), bufferDump(nonConptyControl));
});

test('ConPTY narrowing uses blank rows below the cursor but never drops a coloured row', (t) => {
  const terminals = [];
  t.after(() => { for (const terminal of terminals) terminal.dispose(); });
  const blank = makeTerminal();
  const blankControl = makeTerminal();
  const coloured = makeTerminal();
  const colouredControl = makeTerminal();
  terminals.push(blank, blankControl, coloured, colouredControl);
  for (const terminal of terminals) fillReflowScreen(terminal);

  writeSync(blank, '\x1b[5;1H\x1b[K\x1b[6;1H\x1b[K\x1b[4;1H');
  writeSync(blankControl, '\x1b[5;1H\x1b[K\x1b[6;1H\x1b[K\x1b[4;1H');
  writeSync(coloured, '\x1b[5;1H\x1b[K\x1b[6;1H\x1b[41m\x1b[K\x1b[4;1H');
  writeSync(colouredControl, '\x1b[5;1H\x1b[K\x1b[6;1H\x1b[41m\x1b[K\x1b[4;1H');

  const beforeTop = viewportRow(blank, 0);
  assert.equal(beforeTop, 'old8');
  resizeLikeOwnPty(blank, 10, 6, (data) => blank._core.writeSync(data));
  blankControl.resize(10, 6);
  resizeLikeOwnPty(coloured, 10, 6, (data) => coloured._core.writeSync(data));
  colouredControl.resize(10, 6);

  assert.equal(viewportRow(blank, 0), beforeTop);
  assert.equal(blank.buffer.active.baseY, 7);
  assert.equal(blank.buffer.active.length, 13);
  assert.equal(blankControl.buffer.active.baseY, 9);
  assert.equal(blankControl.buffer.active.length, 15);
  assert.notDeepEqual(bufferDump(blank), bufferDump(blankControl));

  assert.deepEqual(bufferDump(coloured), bufferDump(colouredControl));
  assert.equal(coloured.buffer.active.length, 15);
  const bottomPrivateLine = coloured._core.buffer.lines.get(coloured._core.buffer.lines.length - 1);
  assert.equal(bottomPrivateLine.getTrimmedLength(), 0);
  assert.notEqual(bottomPrivateLine.getBg(0) & 0x3000000, 0);
});

test('ConPTY correction defers to plain resize for scroll regions, null writeSync and alternate screen', (t) => {
  const terminals = [];
  t.after(() => { for (const terminal of terminals) terminal.dispose(); });
  const scenarios = [
    (terminal) => writeSync(terminal, '\x1b[2;5r'),
    null,
    (terminal) => writeSync(terminal, '\x1b[?1049h'),
  ];
  for (const prepare of scenarios) {
    const actual = makeTerminal();
    const control = makeTerminal();
    terminals.push(actual, control);
    fillReflowScreen(actual);
    fillReflowScreen(control);
    prepare?.(actual);
    prepare?.(control);
    resizeLikeOwnPty(actual, 40, 6, prepare === null ? null : (data) => actual._core.writeSync(data));
    control.resize(40, 6);
    assert.deepEqual(bufferDump(actual), bufferDump(control));
  }
});

test('OSC 7 file URI parsing pins platform-independent path forms and rejection cases', () => {
  const cases = [
    ['file:///C:/Users/a%20b/x', { pathFlavor: 'win32' }, 'C:/Users/a b/x', ''],
    ['file://localhost/C:/x', { pathFlavor: 'win32' }, 'C:/x', ''],
    ['file://server/share/dir', { pathFlavor: 'win32' }, `${BS}${BS}server${BS}share${BS}dir`, 'server'],
    ['file://server/share/dir', { pathFlavor: 'win32', remotePosixAuthority: true }, '/share/dir', 'server'],
    ['file://host/home/u/%E4%B8%AD', { pathFlavor: 'posix' }, '/home/u/中', 'host'],
    ['file:///tmp/a#b?c%d e', { pathFlavor: 'posix' }, '/tmp/a#b?c%d e', ''],
    ['file:///home/u', { pathFlavor: 'win32', wslDistro: 'Ubuntu' }, `${BS}${BS}wsl.localhost${BS}Ubuntu${BS}home${BS}u`, ''],
    ['file:///mnt/c/x', { pathFlavor: 'win32', wslDistro: 'Ubuntu' }, `C:${BS}x`, ''],
  ];
  for (const [uri, options, expectedPath, expectedHost] of cases) {
    assert.equal(parseFileUriPath(uri, options), expectedPath, uri);
    assert.deepEqual(parseFileUriPathParts(uri, options), { path: expectedPath, hostname: expectedHost });
  }
  for (const uri of ['file:///tmp/a%00b', 'http://x/y', 'garbage', 'file:///tmp/%E4%ZZ']) {
    assert.equal(parseFileUriPath(uri, { pathFlavor: 'posix' }), null, uri);
    assert.equal(parseFileUriPathParts(uri, { pathFlavor: 'posix' }), null, uri);
  }
});

test('OSC 7 scanner accepts BEL and ST, keeps the last URI and preserves an incomplete scan tail', () => {
  const both = `\x1b]7;file:///a\x07\x1b]7;file:///b${ST}`;
  const seen = [];
  scanOsc7Uris(both, (uri) => seen.push(uri));
  assert.deepEqual(seen, ['file:///a', 'file:///b']);
  assert.equal(extractLastOsc7Uri(both), 'file:///b');

  const invalidThenValid = `\x1b]7;file:///a\x07\x1b]7;file:///bad\x1bX\x1b]7;file:///c\x07`;
  const seenValid = [];
  scanOsc7Uris(invalidThenValid, (uri) => seenValid.push(uri));
  assert.deepEqual(seenValid, ['file:///a', 'file:///c']);
  assert.equal(extractLastOsc7Uri(invalidThenValid), 'file:///c');
  assert.equal(extractLastOsc7Uri('pre\x1b]7;file:///incomplete'), null);

  assert.equal(extractOscScanTail('abc\x1b]7;file:///x', 100), '\x1b]7;file:///x');
  assert.equal(extractOscScanTail('abc\x1b]7;file:///x\x07', 100), '');
  assert.equal(extractOscScanTail(`abc\x1b]7;file:///x${ST}`, 100), '');
  assert.equal(extractOscScanTail('abc\x1b', 100), '\x1b');
  assert.equal(extractOscScanTail('123456\x1b]7;xy', 5), ']7;xy');
});

test('mode rehydrate sequences are exact for every mode combination', () => {
  const cases = [
    [{ alternateScreen: true }, '\x1b[0m\x1b[?1049h'],
    [{ bracketedPaste: true }, '\x1b[?2004h'],
    [{ applicationCursor: true }, '\x1b[?1h'],
    [{ modifyOtherKeys: 0 }, '\x1b[>4;0m'],
    [{ mouseTracking: true, mouseTrackingMode: 'x10' }, '\x1b[?9h\x1b[?1006l'],
    [{ mouseTracking: true, mouseTrackingMode: 'vt200' }, '\x1b[?1000h\x1b[?1006l'],
    [{ mouseTracking: true, mouseTrackingMode: 'drag' }, '\x1b[?1002h\x1b[?1006l'],
    [{ mouseTracking: true, mouseTrackingMode: 'any' }, '\x1b[?1003h\x1b[?1006l'],
    [{ mouseTracking: true, mouseTrackingMode: 'drag', sgrMouseMode: true }, '\x1b[?1002h\x1b[?1006h'],
    [{ mouseTracking: true, mouseTrackingMode: 'drag', sgrMouseMode: true, sgrMousePixelsMode: true }, '\x1b[?1002h\x1b[?1016h'],
    [{ sgrMouseMode: true }, '\x1b[?1006h'],
    [{}, ''],
  ];
  for (const [modes, expected] of cases) {
    assert.equal(buildRehydrateSequences(modes), expected, JSON.stringify(modes));
  }
});

test('rehydrate sequences round-trip through a real headless terminal', (t) => {
  const terminal = makeTerminal({ cols: 20, rows: 5, windowsPty: {} });
  t.after(() => terminal.dispose());
  trackModifyOtherKeys(terminal);
  writeSync(terminal, '\x1b[>4;2m');
  const modes = {
    alternateScreen: true,
    bracketedPaste: true,
    mouseTracking: true,
    mouseTrackingMode: 'drag',
    modifyOtherKeys: 0,
  };
  writeSync(terminal, buildRehydrateSequences(modes));
  const actual = readTerminalModes(terminal);
  assert.equal(actual.alternateScreen, true);
  assert.equal(actual.bracketedPaste, true);
  assert.equal(actual.mouseTracking, true);
  assert.equal(actual.mouseTrackingMode, 'drag');
  assert.equal(actual.modifyOtherKeys, 0);

  const normal = makeTerminal({ cols: 20, rows: 5, windowsPty: {} });
  t.after(() => normal.dispose());
  trackModifyOtherKeys(normal);
  writeSync(normal, buildRehydrateSequences({ applicationCursor: true, bracketedPaste: true }));
  const normalModes = readTerminalModes(normal);
  assert.equal(normalModes.applicationCursor, true);
  assert.equal(normalModes.bracketedPaste, true);
  assert.equal(normalModes.alternateScreen, false);
});

test('mouse encoding read-back follows the real xterm core service', (t) => {
  const terminal = makeTerminal({ cols: 20, rows: 5, windowsPty: {} });
  t.after(() => terminal.dispose());
  writeSync(terminal, '\x1b[?1002h\x1b[?1006h');
  let modes = readTerminalModes(terminal);
  assert.equal(modes.sgrMouseMode, true);
  assert.equal(modes.sgrMousePixelsMode, false);

  writeSync(terminal, '\x1b[?1016h');
  modes = readTerminalModes(terminal);
  assert.equal(modes.sgrMousePixelsMode, true);
  assert.equal(modes.sgrMouseMode, false);

  writeSync(terminal, '\x1b[?1006l');
  modes = readTerminalModes(terminal);
  assert.equal(modes.sgrMouseMode, false);
  assert.equal(modes.sgrMousePixelsMode, false);

  const fresh = makeTerminal({ cols: 20, rows: 5, windowsPty: {} });
  t.after(() => fresh.dispose());
  const freshModes = readTerminalModes(fresh);
  assert.equal(freshModes.sgrMouseMode, false);
  assert.equal(freshModes.sgrMousePixelsMode, false);
});

test('rehydrate sequences reproduce mouse encoding read from a live terminal', (t) => {
  const sgr = makeTerminal({ cols: 20, rows: 5, windowsPty: {} });
  t.after(() => sgr.dispose());
  writeSync(sgr, '\x1b[?1002h\x1b[?1006h');
  assert.equal(buildRehydrateSequences(readTerminalModes(sgr)), '\x1b[?1002h\x1b[?1006h');

  const pixels = makeTerminal({ cols: 20, rows: 5, windowsPty: {} });
  t.after(() => pixels.dispose());
  writeSync(pixels, '\x1b[?1002h\x1b[?1016h');
  assert.equal(buildRehydrateSequences(readTerminalModes(pixels)), '\x1b[?1002h\x1b[?1016h');

  const roundTrip = makeTerminal({ cols: 20, rows: 5, windowsPty: {} });
  t.after(() => roundTrip.dispose());
  writeSync(roundTrip, buildRehydrateSequences(readTerminalModes(sgr)));
  const roundTripModes = readTerminalModes(roundTrip);
  assert.equal(roundTripModes.mouseTrackingMode, 'drag');
  assert.equal(roundTripModes.sgrMouseMode, true);

  const pixelsRoundTrip = makeTerminal({ cols: 20, rows: 5, windowsPty: {} });
  t.after(() => pixelsRoundTrip.dispose());
  writeSync(pixelsRoundTrip, buildRehydrateSequences(readTerminalModes(pixels)));
  assert.equal(readTerminalModes(pixelsRoundTrip).sgrMousePixelsMode, true);
  assert.equal(readTerminalModes(pixelsRoundTrip).sgrMouseMode, false);
});

test('frame restore snapshot is exact and replays alternate screen, modes and cursor', (t) => {
  const terminal = makeTerminal({ cols: 20, rows: 5, windowsPty: {} });
  const serializer = new SerializeAddon();
  terminal.loadAddon(serializer);
  t.after(() => terminal.dispose());
  writeSync(terminal, '\x1b[?1049h\x1b[?1h\x1b[?2004h\x1b[?25l\x1b[?1002h\x1b[?1006h\x1b[3;4Hab');
  const modes = readTerminalModes(terminal);
  assert.equal(modes.sgrMouseMode, true);
  const fields = buildFrameRestoreSnapshotFields(serializer, terminal, modes);
  assert.equal(
    fields.frameRestoreAnsi,
    '\x1b[0m\x1b[?1049h\x1b[?1h\x1b[?2004h\x1b[?1002h\x1b[?1006h\x1b[?25l\x1b[?6l\x1b[3;6H',
  );

  const replayed = makeTerminal({ cols: 20, rows: 5, windowsPty: {} });
  t.after(() => replayed.dispose());
  trackModifyOtherKeys(replayed);
  writeSync(replayed, fields.frameRestoreAnsi);
  assert.equal(replayed.buffer.active.type, 'alternate');
  assert.equal(replayed.modes.applicationCursorKeysMode, true);
  assert.equal(replayed.modes.bracketedPasteMode, true);
  assert.equal(replayed.modes.mouseTrackingMode, 'drag');
  assert.equal(replayed._core.coreService.isCursorHidden, true);
  assert.equal(replayed.buffer.active.cursorX, 5);
  assert.equal(replayed.buffer.active.cursorY, 2);
  assert.equal(readTerminalModes(replayed).sgrMouseMode, true);

  const pixelsTerminal = makeTerminal({ cols: 20, rows: 5, windowsPty: {} });
  const pixelsSerializer = new SerializeAddon();
  pixelsTerminal.loadAddon(pixelsSerializer);
  t.after(() => pixelsTerminal.dispose());
  writeSync(pixelsTerminal, '\x1b[?1049h\x1b[?1h\x1b[?2004h\x1b[?25l\x1b[?1002h\x1b[?1016h\x1b[3;4Hab');
  const pixelsModes = readTerminalModes(pixelsTerminal);
  assert.equal(pixelsModes.sgrMousePixelsMode, true);
  assert.equal(pixelsModes.sgrMouseMode, false);
  const pixelsFields = buildFrameRestoreSnapshotFields(pixelsSerializer, pixelsTerminal, pixelsModes);
  assert.equal(
    pixelsFields.frameRestoreAnsi,
    '\x1b[0m\x1b[?1049h\x1b[?1h\x1b[?2004h\x1b[?1002h\x1b[?1016h\x1b[?25l\x1b[?6l\x1b[3;6H',
  );
  assert.ok(!pixelsFields.frameRestoreAnsi.includes('\x1b[?1006h'));

  const pixelsReplayed = makeTerminal({ cols: 20, rows: 5, windowsPty: {} });
  t.after(() => pixelsReplayed.dispose());
  writeSync(pixelsReplayed, pixelsFields.frameRestoreAnsi);
  assert.equal(readTerminalModes(pixelsReplayed).sgrMousePixelsMode, true);
  assert.equal(readTerminalModes(pixelsReplayed).sgrMouseMode, false);

  const normal = makeTerminal({ cols: 20, rows: 5, windowsPty: {} });
  const normalSerializer = new SerializeAddon();
  normal.loadAddon(normalSerializer);
  t.after(() => normal.dispose());
  assert.deepEqual(buildFrameRestoreSnapshotFields(normalSerializer, normal, { ...readTerminalModes(normal), alternateScreen: false }), {});
});
