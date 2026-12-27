import type { Processor } from 'unified';
import type {} from 'remark-parse';

// Allow emphasis to flank Chinese punctuation inside a sentence. Micromark
// handles the delimiters itself, so escapes, code and source offsets survive.
export function remarkCjk(this: Processor) {
  const extensions = (this.data().micromarkExtensions ??= []);
  extensions.push({
    attentionMarkers: { null: Array.from('“”‘’「」『』（）《》〈〉【】〔〕［］｛｝，。！？：；、…—', (c) => c.charCodeAt(0)) },
  });
}
