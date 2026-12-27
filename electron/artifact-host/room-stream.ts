import { credentialName } from '../agent-drivers/secret-redaction.js';
import type { WorkerCommandSource, WorkerTimelineItem, WorkerTimelineItemStatus } from '../orchestration/worker-timeline.js';
import type { Assignment, Job, Message } from './room-turn.js';

const labels = {
  reasoning: '分析问题',
  command: '执行命令',
  file_change: '修改文件',
  tool_call: '调用工具',
  plan: '整理计划',
};
export type Activity = {
  id: string;
  kind: keyof typeof labels;
  label: string;
  detail: string;
  commandSource?: WorkerCommandSource;
  status: WorkerTimelineItemStatus;
};
// Timeline updates are cumulative, but may stop halfway through a shell word.
// Consume adjacent quoted/unquoted pieces and escapes, including an open tail.
type Word = 'command' | 'shell' | 'query' | 'assignment' | 'prose';
function wordEnd(text: string, start: number, quote: string, mode: Word = 'command', syntax?: Set<number>) {
  let i = start;
  for (; i < text.length; i++) {
    const c = text[i];
    if ((mode === 'prose' || mode === 'assignment') && /[\r\n]/.test(c)) break;
    if (c === '\\' && quote !== "'") {
      // Keep the shell escape on a following query or fragment separator.
      if (syntax && !quote && /[&#]/.test(text[i + 1])) syntax.add(i);
      i++;
    } else if (quote) {
      if (c === quote) {
        syntax?.add(i);
        quote = '';
      }
    } else if (c === '"' || c === "'" || (mode !== 'command' && i === start && c === '\x60')) {
      syntax?.add(i);
      quote = c;
    } else if (mode === 'query') {
      if (/[ \t\r\n;&|<>()\x60]/.test(c)) break;
    } else if (mode === 'shell') {
      // Shell words can contain brackets, braces and commas. Outside quotes
      // also respect the end of an inline Markdown example.
      if (/[\s;&|<>()\x60，。；、！？）]/.test(c)) break;
    } else if (mode === 'prose' || mode === 'assignment') {
      if (/[\s;|，。；、！？）\x60<>]/.test(c) || (mode === 'prose' && c === ')')) break;
      // A closing bracket delimits a wrapper, not a bare assignment word.
      if (mode === 'prose' && (c === ']' || c === '}') &&
          (/["'\x60]/.test(text[i - 1]) || /[\[{][^\]}\n]*$/.test(context(text, start)))) break;
      if (c === '.' && /["'\x60]/.test(text[i - 1]) && !/\S/.test(text[i + 1] ?? '')) break;
      // Commas and ampersands can also be part of a bare password.
      if (c === ',' || c === '&') {
        if (/\s/.test(text[i + 1] ?? '')) break;
        if (mode === 'prose' && /^["']?[\w.-]+["']?\s*[:=]/.test(text.slice(i + 1))) break;
      }
    } else if (/[\s;&|<>]/.test(c)) break;
  }
  return Math.min(i, text.length);
}

const credentialKey = new RegExp(String.raw`(?<key>${credentialName.source}["']?[ \t]*(?:=|:(?!:))[ \t]*)`);
const authentication = /(?:Authorization["']?[ \t]*:[ \t]*["']?(?:Bearer|Basic|Token)|Bearer)[ \t]+/;
// Scan later path segments separately, even if the basename is still streaming.
const keyLiteral = /\b(sk[-_](?![a-z-]+\/)|gh[pousr]_|github_pat_|xox[baprs]-|AKIA|eyJ)([\w-]+)(?:[./+=~][\w./+=~-]*)?/g;
const flag =
  /(?:--?(?:proxy-user|user|auth|token|api-key|apikey|password|passwd|pwd|secret|cookie|credential|u)(?=$|[\s="'])|-u)(?:\s*=\s*|\s+)?/;

// Limit lookbehind for cumulative updates containing many assignments. Never
// apply this bound to a credential itself, which may span the whole message.
function context(text: string, end: number) {
  return text.slice(Math.max(0, end - 512), end);
}

function skipTrivia(text: string, start: number) {
  const trivia = /\s+|\/\*[\s\S]*?(?:\*\/|$)|\/\/[^\r\n]*/y;
  trivia.lastIndex = start;
  while (trivia.test(text)) start = trivia.lastIndex;
  return start;
}

// Find the next top-level separator in a declaration, skipping strings,
// comments and nested types/expressions. Do not cross a statement boundary.
function bindingEnd(text: string, start: number, mode: 'type' | 'parameter' | 'expression') {
  const stack: string[] = [];
  // In an expression '<' can also be a comparison. Only group a call's
  // type arguments when a closing angle and call are present.
  const typeArguments = /<[^;=\r\n()]*>\s*\(/y;
  for (let i = start; i < text.length; i++) {
    const c = text[i];
    if (/["'\x60]/.test(c)) i = stringEnd(text, i);
    else if (c === '/' && /[/*]/.test(text[i + 1])) i = skipTrivia(text, i) - 1;
    else if (c === '=' && text[i + 1] === '>') i++;
    else if (c === '<') {
      typeArguments.lastIndex = i;
      if (mode !== 'expression' || typeArguments.test(text)) stack.push(c);
    } else if (/[({\[]/.test(c)) stack.push(c);
    else if (/[)}\]]/.test(c) || (c === '>' && stack.at(-1) === '<')) {
      if (!stack.length) return i;
      stack.pop();
    } else if (!stack.length) {
      if (c === ',' || c === ';' || (mode !== 'expression' && c === '=')) return i;
      if (mode !== 'parameter' && /[\r\n]/.test(c) && !/^\s*[,=|&]/.test(text.slice(i))) return i;
    }
  }
  return text.length;
}

function stringEnd(text: string, start: number) {
  let end = start + 1;
  while (end < text.length && text[end] !== text[start]) {
    if (text[end] === '\\') end++;
    end++;
  }
  return Math.min(end, text.length);
}

const shellLanguage = /^(?:sh|bash|zsh|shell)$/;

// Outside a fence, require an argument position, not a string in a
// declaration, return statement or function call. A standalone quoted
// expression has no preceding command word.
function shellArgument(text: string, start: number, language: string, command: boolean) {
  if (language) return shellLanguage.test(language);
  const line = context(text, start).split(/[\r\n;|\x60]/).at(-1)!.trimStart();
  if (command && /^[\w.-]+=$/.test(line)) return true;
  if (/^(?:const|let|var|return|throw|yield)\b/.test(line) || /(?:=>|[=(:,+])\s+$/.test(line)) return false;
  return (command || /^[\w$./~+-]\S*[ \t]/.test(line)) && /[ \t](?:[\w.-]+=)?$/.test(line);
}

type Mask = { start: number; end: number; replacement?: string };
type DisplaySource = 'text' | WorkerCommandSource | 'quoted-argv' | 'legacy';

// A source string ends at its quote. A shell argument may continue through
// several quoted and unquoted pieces. Keep shell delimiters in place and
// replace only the data, once per query value, even in an unfinished word.
function queryValues(text: string, source: DisplaySource) {
  const values = new Map<number, Mask>();
  const languageAt = fenceContext(text);
  let argumentStart = 0, nextArgument = 0;
  // A shell word can quote the whole option (including its name), just
  // the URL, or only later pieces. Scan from the start of that quoting.
  const urls = /(?:(["'\x60])(?:[\w.-]+=)?|(?<=^|[\s=]))(?:[a-z][\w+.-]*:\/\/|[\w./%~-]*\?)/gi;
  for (let match; (match = urls.exec(text)); ) {
    const shell = match[1] !== '\x60' && shellArgument(text, match.index, languageAt(match.index), source !== 'text');
    if (!shell && !match[1]) continue;
    const from = match.index + (match[1] ? 1 : 0);
    const syntax = shell ? new Set<number>() : undefined;
    // A bare argv URL can contain literal parentheses. Inside a quoted
    // argument (e.g. code passed to -c), keep the original query delimiters.
    if (source === 'argv') {
      while (nextArgument <= match.index) {
        argumentStart = nextArgument;
        nextArgument = wordEnd(text, argumentStart, '') + 1;
      }
    }
    const bareArgument = source === 'quoted-argv' || (source === 'argv' && text[argumentStart] !== "'");
    const mode = bareArgument && !match[1] ? 'command' : 'query';
    const end = shell ? wordEnd(text, match.index, '', mode, syntax) : stringEnd(text, match.index);
    urls.lastIndex = end + 1;
    const url = text.slice(from, end).split(shell ? /#/ : /[#\r\n]/, 1)[0];
    const query = url.indexOf('?');
    if (query < 0) continue;
    for (const pair of url.slice(query).matchAll(/[?&][^?=&]*=[ \t]*([^&]*)/g)) {
      const stop = from + query + pair.index + pair[0].length;
      const start = stop - pair[1].length;
      const value: Mask = { start, end: stop };
      if (syntax) {
        let masked = false;
        value.replacement = '';
        for (let i = start; i < stop; i++) {
          if (syntax.has(i)) value.replacement += text[i];
          else if (!masked) {
            value.replacement += '***';
            masked = true;
          }
        }
      }
      // The key matcher consumes horizontal padding after '='. If the word
      // itself ends there, the next argument is not an empty key's value.
      let keyEnd = start;
      if (shell && start === end) while (/[ \t]/.test(text[keyEnd])) keyEnd++;
      // Old command rows joined argv without quoting. Even after a previous
      // mask, every following word can still belong to this same value.
      values.set(keyEnd, shell && source === 'legacy' ? { start: keyEnd, end: text.length } : value);
    }
  }
  return values;
}

// Matches arrive in document order. Read fence markers once per snapshot,
// including an opening fence whose closing line has not arrived yet.
function fenceContext(text: string) {
  const fences = /^[ \t]*(\x60{3,}|~{3,})[ \t]*([.\w-]*)[^\r\n]*/gm;
  let next = fences.exec(text);
  let marker = '';
  let language = '';
  return (pos: number) => {
    while (next && next.index < pos) {
      if (!marker) {
        marker = next[1];
        language = next[2].toLowerCase();
      } else if (next[1].startsWith(marker) && next[0].trim() === next[1]) {
        marker = language = '';
      }
      next = fences.exec(text);
    }
    return language;
  };
}

// Record binding positions, not everything after a keyword. A comma inside
// a call is not a new declarator, nor is a comma in an export a new word.
function declarations(text: string, source: DisplaySource) {
  const code = new Set<number>();
  const shell = new Set<number>();
  const names = new Map<string, number>();
  const keyword = /\b(?:(let|const|var)\b|(?:export|env|declare|local|readonly|typeset)(?:[ \t]+-[\w-]+)*[ \t]+)/g;
  const identifier = /[\w$]+/y;
  for (const match of text.matchAll(keyword)) {
    let pos = match.index + match[0].length;
    if (match[1]) {
      while (pos < text.length) {
        pos = skipTrivia(text, pos);
        identifier.lastIndex = pos;
        const name = identifier.exec(text)?.[0];
        if (name) {
          code.add(pos);
          if (match[1] !== 'const' && !names.has(name)) names.set(name, pos);
          pos = skipTrivia(text, pos + name.length);
          if (text[pos] === ':') pos = bindingEnd(text, pos + 1, 'type');
        } else if (text[pos] === '{' || text[pos] === '[') {
          pos = bindingEnd(text, pos, 'type');
        } else break;
        if (text[pos] === '=') pos = bindingEnd(text, skipTrivia(text, pos + 1), 'expression');
        if (text[pos] !== ',') break;
        pos++;
      }
    } else {
      while (pos < text.length) {
        const start = /["']/.test(text[pos]) ? pos + 1 : pos;
        identifier.lastIndex = start;
        if (!identifier.test(text) || text[identifier.lastIndex] !== '=') break;
        shell.add(start);
        pos = wordEnd(text, pos, '', 'shell');
        if (!/[ \t]/.test(text[pos])) break;
        while (/[ \t]/.test(text[pos])) pos++;
      }
    }
  }
  return { code, shell, names, languageAt: fenceContext(text), queries: queryValues(text, source) };
}

// A comma may follow a nested call or object. Walk back only through
// this list, so that an earlier, closed call cannot turn prose into code.
function listHead(before: string, from = /[({,]\s*["']?$/.exec(before)?.index ?? -1, acrossMembers = false) {
  let depth = 0;
  for (let i = from; i >= 0; i--) {
    const c = before[i];
    if (/["'\x60]/.test(c)) {
      while (--i >= 0) {
        if (before[i] === c && before[i - 1] !== '\\') break;
      }
    } else if (/[)}\]]/.test(c)) depth++;
    else if (/[({\[]/.test(c)) {
      if (!depth) return before.slice(0, i + 1);
      depth--;
    } else if (!depth && c === ';' && !acrossMembers) break;
  }
  return '';
}

// Decide from the opening side alone. The closing parenthesis, return type
// and method body may all be missing from a live snapshot.
function parameterList(head: string) {
  if (!head.endsWith('(')) return false;
  const prefix = head.slice(0, -1).trimEnd();
  const fn = /(?:\bfunction\b\s*\*?\s*[$\p{ID_Continue}]*|[=(,]|=>|\basync|\breturn)\s*(?:<[^;()]*>)?$/u;
  if (fn.test(prefix)) return true;

  // A method is a direct member, unlike a call inside a method body or
  // field initializer. Skip complete sibling methods and their parameters.
  const owner = listHead(prefix, prefix.length - 1, true);
  if (!/(?:\b(?:class|interface)\b[^{;]*|[=:(,]|\breturn)\s*\{$/.test(owner)) return false;
  const member = prefix.slice(owner.length).replace(/<[^;()]*>$/, '').trimEnd();
  const name = /(?:#?[$\p{ID_Continue}]+|\[[^\]]+\]|"[^"]+"|'[^']+')$/u.exec(member);
  if (!name) return false;
  const modifiers = /(?:^|[};,\n])\s*(?:(?:public|private|protected|static|override|abstract|async|get|set)\s+)*\*?\s*$/;
  return modifiers.test(member.slice(0, name.index));
}

// For nested maps look at the outer container. A colon by itself could
// introduce either a YAML value or a field inside a JS object expression.
function flowMapping(head: string) {
  while (head.endsWith('{') || head.endsWith('[')) {
    if (/(?:[=(]|\breturn)\s*[\[{]$/.test(head)) return false;
    const parent = listHead(head, head.length - 2);
    if (!parent) return /(?:^|[\r\n:\x60-])[ \t]*[\[{]$/.test(head);
    head = parent;
  }
  return false;
}

type Binding = Mask | 'skip' | 'shell' | 'assignment' | 'prose';

// Configuration values are scalars. A parenthesis, '=' or whitespace inside
// one cannot reclassify it as a call, another assignment or a type annotation.
function scalar(text: string, start: number, mode: 'dotenv' | 'yaml' | 'flow'): Binding {
  const quote = text[start];
  if (mode !== 'dotenv' && /[\[{]/.test(quote)) return 'skip';
  if (/["']/.test(quote) || (mode === 'dotenv' && quote === '\x60')) {
    let end = stringEnd(text, start);
    if (mode !== 'dotenv' && quote === "'") {
      while (text[end + 1] === "'") end = stringEnd(text, end + 1);
    }
    return end > start + 1 ? { start: start + 1, end } : 'skip';
  }
  let end = start;
  while (end < text.length) {
    const c = text[end];
    if (/[\r\n]/.test(c) || (mode === 'flow' && /[,\]}]/.test(c))) break;
    if (c === '#' && (mode === 'dotenv' || end === start || /\s/.test(text[end - 1]))) break;
    end++;
  }
  while (end > start && /[ \t]/.test(text[end - 1])) end--;
  return end > start ? { start, end } : 'skip';
}

// Code values can be grouped. Scan only the literal contents so that even an
// unfinished snapshot retains the quotes, comments, parentheses and suffix.
function literal(text: string, start: number) {
  start = skipTrivia(text, start);
  while (text[start] === '(') start = skipTrivia(text, start + 1);
  if (/["'\x60]/.test(text[start] ?? '')) {
    const end = stringEnd(text, start);
    return end > start + 1 ? { start: start + 1, end } : 'skip';
  }
  const number = /^[+-]?\d[\w.]*/.exec(text.slice(start));
  if (number) return { start, end: start + number[0].length };
}

// Both display paths make the same decision before reading any part of a
// value. Keep bare credentials on the word path unless there is code syntax.
function binding(text: string, key: string, start: number, declared: ReturnType<typeof declarations>): Binding {
  const pos = start - key.length;
  const before = context(text, pos);
  const colon = key.trimEnd().endsWith(':');
  const query = declared.queries.get(start);
  if (query) return query.end > start ? query : 'skip';
  if (colon && /:\/\/[^\s/?#:@，。；、）\x60]*$/.test(before)) return 'skip';
  if (/^token[ \t]*[:=]/i.test(key) && /\bdesign[ \t]+$/i.test(before)) return 'skip';

  const language = declared.languageAt(pos);
  const script = /^(?:[jt]sx?|typescript|javascript)$/.test(language);
  // Comments and constructor parameter properties can intervene between
  // the list separator and a typed name. Keep offsets in the source intact.
  const head = listHead(colon
    ? before.replace(/\/\*[\s\S]*?\*\//g, ' ').replace(/\b(?:(?:public|protected|private|override|readonly)\s+)+$/, '')
    : before);
  if (!colon) {
    if (/^(?:dotenv|\.?env)$/.test(language)) return scalar(text, start, 'dotenv');
    if (shellLanguage.test(language) || declared.shell.has(pos)) return 'shell';
  } else {
    const yaml = /^ya?ml$/.test(language);
    const flow = head.endsWith('{') && (yaml || (!script && flowMapping(head)));
    if (flow || yaml) return scalar(text, start, flow ? 'flow' : 'yaml');
  }

  // The second '=' in NAME==value can be part of a bare password.
  if (key.endsWith('=')) {
    if (text[start] === '>') return 'skip';
    if (text[start] === '=') {
      const expression = /(?:[(!=.]|&&|\|\||\b(?:return|if|while|assert))\s*$/.test(before);
      const strict = text[start + 1] === '=' && /[a-z]/.test(key) && !/[?&]$/.test(before);
      if (/\s=$/.test(key) || expression || strict) return 'skip';
    }
  }

  const field = !head.endsWith('(') && /\b(?:class|interface|type)\s+[\w$]+[^{;]*\{[^{}]*$/.test(before);
  const destructuring = /\b(?:let|const|var)\s*\{$/.test(head);
  const parameter = parameterList(head);
  const typed = declared.code.has(pos) || field || destructuring || parameter;
  const argument = !parameter && /[\w$\])]\($/.test(head);
  const property = head.endsWith('{') && (/(?:[=:(\[,]|\breturn)\s*\{$/.test(head) || /["']/.test(key));
  const name = key.split(/[\s:='"]/)[0];
  const reassigned = !colon && (declared.names.get(name) ?? Infinity) < pos && /;\s*$/.test(before);

  // A named argument or object property has a value immediately after ':'.
  // A type annotation instead ends at this binding's own top-level '='.
  if (colon && (typed || head.endsWith('('))) {
    const equal = bindingEnd(text, skipTrivia(text, start), head.endsWith('(') ? 'parameter' : 'type');
    if (text[equal] === '=' && text[equal + 1] !== '=' && text[equal - 1] !== '!') {
      const value = literal(text, equal + 1);
      if (value) return value;
    }
    if (typed || (!argument && /^\)\s*=>/.test(text.slice(equal)))) return 'skip';
  }
  if (typed || reassigned || property || (colon && argument)) return literal(text, start) ?? 'skip';

  if (!colon) {
    if (argument) {
      // A word passed as KEY=value can begin with digits and carry on
      // through punctuation. Only quoted/grouped arguments use code spans.
      const direct = literal(text, start);
      if (direct && (direct === 'skip' || direct.start !== start)) return direct;
      const end = wordEnd(text, start, '', 'prose');
      return end > start ? { start, end } : 'skip';
    }
    if (script && text[start] === '(') return literal(text, start) ?? 'skip';
    // With no declaration, an opening '(' alone is not evidence of code.
    // Keep the whole word masked until a standalone statement is clear.
    const call = /^(await\s+)?[a-z_$][\w$]*(?:\??\.[\w$]+)*\s*\(([^()\r\n]*)\)[ \t]*(;|$|[\r\n])/;
    const invocation = /\s/.test(key) && call.exec(text.slice(start));
    if (invocation) {
      const [, awaited, args, terminator] = invocation;
      if (script || awaited || (/[a-z]/.test(name) && (!args || terminator === ';'))) return 'skip';
    }
    // Bare environment assignments can start a command or follow another
    // word. Do not reinterpret ',name=' in that word as a prose delimiter.
    if (!head && /(?:^|[\s;|\x60]|&&)$/.test(before)) return 'assignment';
  }
  return 'prose';
}

// Group 1, if set, is the opening quote of a whole assignment or header.
function maskWords(text: string, prefix: RegExp, source: DisplaySource) {
  const command = source !== 'text';
  let result = '', offset = 0;
  let declared: ReturnType<typeof declarations> | undefined;
  for (let match; (match = prefix.exec(text)); ) {
    let start = prefix.lastIndex;
    const key = match.groups?.key;
    const value = key ? binding(text, key, start, declared ??= declarations(text, source)) : 'prose';
    if (value === 'skip') continue;
    if (typeof value === 'object') {
      result += text.slice(offset, value.start) + (value.replacement ?? '***');
      offset = prefix.lastIndex = value.end;
      continue;
    }

    let outer = match[1] ?? '';
    if (command) {
      // Quoting just the flag ('--user' value) leaves the value outside.
      if (outer && text[start] === outer && /[-\w]$/.test(match[0])) {
        start++;
        outer = '';
        if (text[start] === '=') start++;
        while (/\s/.test(text[start] ?? '')) start++;
      }
    } else {
      const tail = text.slice(start);
      if (/^Bearer[ \t]+$/i.test(match[0]) &&
          (!/^[A-Za-z0-9._~+\/=-]/.test(tail) || /^authentication\b/i.test(tail))) continue;
      if (/^\{(?:true|false|null|undefined)\}/.test(tail)) continue;
      const before = text[match.index - 1];
      outer = match[0].match(/["'](?=Bearer|Basic|Token)/i)?.[0] ??
        (/["']/.test(before) && !/["']\s*[:=]/.test(match[0]) ? before : '');
    }
    // Old rows could flatten an argv value into several words with no safe end.
    const mode = command && text[match.index] !== '\x60' ? 'command' : value;
    let end = source === 'legacy' ? text.length : wordEnd(text, start, outer, mode);
    const quote = text[start];
    const quoted = !command && !outer && /["'\x60]/.test(quote ?? '');
    const closed = command ? outer && text.slice(start, end).includes(outer)
      : end > start + (quoted ? 1 : 0) && text[end - 1] === (outer || quote);
    result += text.slice(offset, start) + (quoted && closed ? quote : '') + (end > start ? '***' : '');
    if ((outer || quoted) && closed) result += outer || quote;
    if (!command && /^cookie[ \t]*:/i.test(match[0])) {
      const pair = /;[ \t]*[\w.-]+=[ \t]*/y;
      pair.lastIndex = end;
      while (pair.exec(text)) {
        result += text.slice(end, pair.lastIndex) + '***';
        end = pair.lastIndex = wordEnd(text, pair.lastIndex, '', 'prose');
      }
    }
    offset = prefix.lastIndex = end;
  }
  return result + text.slice(offset);
}

// Preserve prose and Markdown delimiters. An unfinished quoted value ends
// at the current cumulative boundary. Never normalize the original message.
function maskValues(raw: string, source: DisplaySource, streaming = false) {
  const command = source !== 'text';
  // Keep ordinary host:port URLs intact. During streaming a numeric value
  // may still turn out to be a password when the next chunk supplies '@'.
  let text = raw.replace(
    /(\b[a-z][\w+.-]*:\/\/[^\s/:@"?#\[]*:)([^\s/?#，。；、）\x60]*)/gi,
    (all, prefix, authority, at) => {
      const separator = authority.lastIndexOf('@');
      if (separator >= 0) return prefix + '***' + authority.slice(separator);
      if (!prefix.endsWith('://:') && /^\d+["')\]}<>.,;]*$/.test(authority) &&
          (at + all.length < raw.length || (!command && !streaming))) return all;
      return prefix + '***';
    },
  );
  if (command) {
    text = maskWords(text, new RegExp('(["\']?)\\b' + authentication.source, 'gi'), source);
    text = maskWords(
      text,
      new RegExp(String.raw`(?:^|[\s.;&|?{,=(\x60，。；、])(["']?)(?:${flag.source}|${credentialKey.source})`, 'gi'),
      source,
    );
  } else {
    text = maskWords(text, new RegExp(String.raw`\b(?:${authentication.source}|${credentialKey.source})`, 'gi'), source);
  }
  return text.replace(keyLiteral, (all, key, body, at) => {
    // Hide even a short live tail until a delimiter disambiguates it from a
    // CSS class or a path such as sk-ui/src/button.ts.
    if (streaming && at + all.length === text.length) return '***';
    if (body.length < 8 && !(key === 'eyJ' && all.includes('.'))) return all;
    if (key.startsWith('sk')) {
      if (/^[a-z-]{1,19}$/.test(body)) return all;
      // Lowercase, hyphenated component names can be long. Do not mistake
      // their length alone for the randomness of a standalone API key.
      if (/^[a-z]+(?:-[a-z]+)+$/.test(body)) return all;
      if (/^[a-z][a-z0-9_-]*$/.test(body) &&
          /(?:\.|\bclass(?:Name)?\s*=\s*["'][^"']*)$/.test(context(text, at))) return all;
    }
    return '***';
  });
}

function displayCommand(raw: string, source: Exclude<DisplaySource, 'text'>, streaming = false) {
  const clean = maskValues(raw.replace(/\\\r?\n/g, ''), source, streaming).trim().replace(/\s+/g, ' ');
  // A legacy activity may consist solely of a curl user:password argument.
  if (/^[\w.-]+:[^/\s]+$/.test(clean) && !clean.endsWith(':***')) return '***';
  return clean.length > 110 ? clean.slice(0, 109) + '…' : clean;
}

export function redactCommand(raw: string, legacy = false, streaming = false) {
  return displayCommand(raw, legacy ? 'legacy' : 'shell', streaming);
}

export function redactStoredCommand(raw: string, format?: Job['commandFormat'], source?: WorkerCommandSource) {
  // Unmarked histories flattened argv. The first quoted-argv writer kept
  // boundaries but no per-step source, so retain its conservative argv rule.
  if (format !== 'quoted-argv') return displayCommand(raw, 'legacy');
  return displayCommand(raw, source === 'shell' || source === 'argv' ? source : format);
}

export function publicText(value: string, streaming = false) {
  return maskValues(value, 'text', streaming);
}

// Project copies for IPC and persistence. Keep the exact inputs for execution,
// approval, resume and delegation inside the host.
export function publicMessage(row: Message): Message {
  const safe = { ...row, text: publicText(row.text ?? '') };
  const job = row.job;
  if (job) {
    safe.job = { ...job, question: publicText(job.question ?? '') };
    if (job.review) safe.job.review = publicText(job.review);
    if (job.assignments)
      safe.job.assignments = job.assignments.map((a) => ({ ...a, question: publicText(a.question) }));
  }
  return safe;
}

function activity(item: WorkerTimelineItem): Activity | undefined {
  let detail;
  let commandSource: WorkerCommandSource | undefined;
  switch (item.kind) {
    case 'reasoning':
      detail = item.summary?.trim().split(/\r?\n/, 1)[0] ?? '';
      break;
    case 'command':
      commandSource = item.commandSource ?? 'shell';
      detail = displayCommand(item.command, commandSource, item.status === 'running');
      break;
    case 'file_change':
      detail = item.files.map((file) => file.path).join('、');
      break;
    case 'tool_call':
      detail = [item.tool, item.progress].filter(Boolean).join(' · ');
      break;
    case 'plan':
      detail = item.steps?.find((step) => step.status === 'in_progress')?.step ?? item.text ?? '';
      break;
    default:
      return;
  }
  const clean =
    item.kind === 'command'
      ? detail
      : publicText(detail || '', true)
          .replace(/\s+/g, ' ')
          .trim();
  return {
    id: item.id,
    kind: item.kind,
    status: item.status,
    label: labels[item.kind],
    ...(commandSource && { commandSource }),
    detail: item.kind !== 'command' && clean.length > 100 ? clean.slice(0, 99) + '…' : clean,
  };
}

// Hold a possible delegation envelope from the very first brace or partial
// Markdown fence, before the assignments field can be recognized.
function envelopeStart(text: string) {
  // Leave ordinary inline code, stylesheets and Markdown streamable.
  return text.search(/\{\s*(?:"|$)|(?:^|\n)\s*`{1,3}(?:j(?:s(?:o(?:n)?)?)?)?\s*$|`{3}json\b/i);
}
export function parseReply(text: string): { text: string; assignments?: Assignment[] } {
  const start = envelopeStart(text);
  if (start < 0) return { text };
  const json = text
    .slice(start)
    .trim()
    .replace(/^\x60{3}(?:json)?\s*|\s*\x60{3}\s*$/gi, '');
  try {
    const value = JSON.parse(json);
    if (value && (Object.hasOwn(value, 'assignments') || Object.hasOwn(value, 'answer'))) {
      const answer = typeof value.answer === 'string' ? value.answer.trim() : '';
      return {
        text: answer || '分工方案已整理',
        assignments: Array.isArray(value.assignments)
          ? value.assignments.map((a: Record<string, unknown> | null) => {
              const member = a?.member ?? a?.handle;
              const question = a?.question ?? a?.task;
              return {
                member: typeof member === 'string' ? member : '',
                question: typeof question === 'string' ? question : '',
              };
            })
          : undefined,
      };
    }
  } catch {
    if (/"assignments"\s*:|^\s*\{\s*"(?:answer|assignments)"/.test(json))
      return { text: '分工方案格式不完整，请重试' };
  }
  return { text };
}

export function finalReply(raw: string) {
  const { text, assignments } = parseReply(raw);
  return {
    text: publicText(text),
    assignments: assignments?.map((a) => ({ ...a, question: publicText(a.question) })),
  };
}

type Stream = { rowId: string; text: string; progress: string; activities: Activity[] };

// Timeline items are live cumulative snapshots. Read them once per batch and
// send only the affected row so simultaneous members never overwrite each other.
export function roomStream(job: Job, response: Message, emit: (data: Stream) => void) {
  const messages = new Map<string, Extract<WorkerTimelineItem, { kind: 'message' }>>();
  const steps = new Map<string, WorkerTimelineItem>();
  let timer: ReturnType<typeof setTimeout> | undefined;
  let previous = '';
  let answering = false;
  const flush = () => {
    if (!timer) return;
    clearTimeout(timer);
    timer = undefined;
    const raw = [...messages.values()]
      .map((item) => item.text)
      .join('\n')
      .slice(0, 16000);
    const start = envelopeStart(raw);
    const text = publicText(start < 0 ? raw : raw.slice(0, start).trimEnd(), true);
    const activities = [...steps.values()].flatMap((item) => activity(item) ?? []);
    const last = activities.at(-1);
    const progress =
      start >= 0
        ? '正在整理分工方案'
        : answering
          ? '正在回复'
          : last
            ? [
                last.status === 'running'
                  ? '正在' + last.label
                  : last.label + (last.status === 'completed' ? '完成' : '未完成'),
                last.detail,
              ]
                .filter(Boolean)
                .join(' · ')
            : '处理中';
    const data = { rowId: response.id, text, progress, activities };
    const key = JSON.stringify(data);
    if (key === previous) return;
    previous = key;
    response.text = text;
    job.progress = progress;
    job.activities = activities;
    if (activities.some((step) => step.kind === 'command')) job.commandFormat = 'quoted-argv';
    emit(data);
  };
  return {
    push(item: WorkerTimelineItem) {
      if (item.kind === 'message') {
        if (item.role !== 'assistant') return;
        messages.set(item.id, item);
        answering = true;
      } else if (Object.hasOwn(labels, item.kind)) {
        steps.delete(item.id);
        steps.set(item.id, item);
        if (steps.size > 10) steps.delete(steps.keys().next().value!);
        answering = false;
      } else return;
      timer ??= setTimeout(flush, 50);
    },
    flush,
  };
}
