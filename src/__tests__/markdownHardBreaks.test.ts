// Markdown collapses a lone newline into a space, which is right for prose and
// wrong for the line-per-line text this app stores: memory bodies, system
// prompts and the injected sub-memory map. insertHardBreaks marks those newlines
// as real breaks without disturbing code or block structure; MarkdownRenderer
// applies it for its `hardBreaks` prop.

import { insertHardBreaks } from '../renderer/utils/markdownBreaks';

describe('insertHardBreaks', () => {
  it('turns lone newlines into hard breaks', () => {
    expect(insertHardBreaks('Mika is a friend.\nShe likes trains.')).toBe(
      'Mika is a friend.  \nShe likes trains.  ',
    );
  });

  it('keeps the sub-memory map readable line by line', () => {
    const map = [
      'Trips with Mika.',
      '',
      'Sub-memories:',
      '- Tokyo 2025 (tags: travel)',
      '- Notes (tags: none)',
    ].join('\n');
    const out = insertHardBreaks(map).split('\n');
    expect(out[0]).toBe('Trips with Mika.  ');
    expect(out[1]).toBe('');
    expect(out[2]).toBe('Sub-memories:  ');
    // List items start their own block, so no hard break is appended.
    expect(out[3]).toBe('- Tokyo 2025 (tags: travel)');
    expect(out[4]).toBe('- Notes (tags: none)');
  });

  it('leaves fenced code exactly as written', () => {
    const src = ['Steps:', '```', 'a', 'b  ', '```', 'done'].join('\n');
    const out = insertHardBreaks(src).split('\n');
    expect(out[1]).toBe('```');
    expect(out[2]).toBe('a');
    expect(out[3]).toBe('b  ');
    expect(out[4]).toBe('```');
    expect(out[5]).toBe('done  ');
  });

  it('leaves headings, quotes and table rows alone', () => {
    const out = insertHardBreaks(
      ['# Title', '> quoted', '| a | b |'].join('\n'),
    ).split('\n');
    expect(out).toEqual(['# Title', '> quoted', '| a | b |']);
  });

  it('does not stack breaks on lines that already end in whitespace', () => {
    expect(insertHardBreaks('hard break  \nnext')).toBe('hard break  \nnext  ');
  });
});
