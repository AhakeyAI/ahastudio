import {
  ensureCodeLanguageLoaded,
  tokenizeCodeLinesSync,
  tokenizeDiffRowsSync,
} from './code-syntax-highlight';
import type {
  CodeHighlightTokens,
  CodeHighlightWorkerMessage,
  CodeHighlightWorkerResponse,
} from './code-syntax-highlight-client';

const latestRequests = new Map<string, number>();
const workerScope = self as unknown as {
  onmessage: ((event: MessageEvent<CodeHighlightWorkerMessage>) => void) | null;
  postMessage: (message: CodeHighlightWorkerResponse) => void;
};

workerScope.onmessage = async (event) => {
  const data = event.data;
  if (data.type === 'cancel') {
    latestRequests.delete(data.consumer);
    return;
  }
  const { id, consumer, source, lang, appearance } = data;
  latestRequests.set(consumer, id);
  const loaded = await ensureCodeLanguageLoaded(lang);
  let tokens: CodeHighlightTokens = null;
  if (loaded && latestRequests.get(consumer) === id) {
    tokens = source.kind === 'code'
      ? tokenizeCodeLinesSync(source.lines, lang, appearance)
      : tokenizeDiffRowsSync(source.rows, lang, appearance);
  }
  // Drop finished consumer entries so long sessions never accumulate stale keys.
  if (latestRequests.get(consumer) === id) {
    latestRequests.delete(consumer);
  }
  workerScope.postMessage({ id, tokens });
};
