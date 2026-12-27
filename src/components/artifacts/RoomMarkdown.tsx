import { memo } from 'react';
import Markdown from 'react-markdown';
import gfm from 'remark-gfm';
import type { Processor } from 'unified';
import { content } from 'micromark-core-commonmark';
import type { Construct, State } from 'micromark-util-types';
import { remarkCjk } from '../../lib/remark-cjk';

// Match only the driver's literal placeholder, before inline or block HTML.
const placeholder: Construct = {
  tokenize(effects, ok, nok) {
    const literal = '<redacted>';
    let index = 0;
    const match: State = (code) => {
      if (code !== literal.charCodeAt(index)) return nok(code);
      if (index === 0) effects.enter('data');
      effects.consume(code);
      if (++index < literal.length) return match;
      effects.exit('data');
      return ok;
    };
    return match;
  },
};

// An inline mask such as :***@host can otherwise open emphasis that ends
// at the next =***. Tokenize it as literal text without changing code spans.
function remarkRoomMasks(this: Processor) {
  const extensions = (this.data().micromarkExtensions ??= []);
  const lt = '<'.charCodeAt(0);
  extensions.push({
    text: { [lt]: placeholder },
    flow: {
      [lt]: {
        // A standalone tag would consume every line until the next blank line.
        // Keep normal paragraph parsing, including Markdown on subsequent lines.
        tokenize(effects, ok, nok) {
          if (this.interrupt) return nok;
          return effects.check(placeholder, effects.attempt(content, ok, nok), nok);
        },
      },
    },
  });
  const star = '*'.charCodeAt(0);
  extensions.push({ text: {
    [star]: {
      tokenize(effects, ok, nok) {
        if (!this.previous || !/[=:"']/.test(String.fromCharCode(this.previous))) return nok;
        let count = 0;
        const mask: State = (code) => {
          if (count === 3) {
            if (code !== null && code > 0 && !/[\s@"'.,;，。；、）)\]}&\x60]/.test(String.fromCharCode(code))) return nok(code);
            effects.exit('data');
            return ok(code);
          }
          if (code !== star) return nok(code);
          if (count === 0) effects.enter('data');
          count++;
          effects.consume(code);
          return mask;
        };
        return mask;
      },
    },
  } });
}

export const RoomMarkdown = memo(function RoomMarkdown({ text }: { text: string }) {
  return (
    <div className="answer">
      <Markdown
        skipHtml
        remarkPlugins={[gfm, remarkCjk, remarkRoomMasks]}
        urlTransform={() => ''}
        components={{
          a: ({ children }) => <span>{children}</span>,
          img: ({ alt }) => <span>{alt}</span>,
          input: ({ checked }) => <span>{checked ? '☑' : '☐'}</span>,
        }}
      >
        {text}
      </Markdown>
    </div>
  );
});
