// Markdown collapses a lone newline into a space, which is right for prose and
// wrong for text authored one item per line: memory bodies, system prompts and
// the injected sub-memory map all lose their shape. This helper marks those
// newlines as real (hard) breaks. Used by MarkdownRenderer's `hardBreaks` prop;
// unit-tested in src/__tests__/markdownHardBreaks.test.ts.

/* eslint import/prefer-default-export: off */

const FENCE = /^\s*(```+|~~~+)/;
/** Lines that open a new markdown block already break the line before them. */
const BLOCK_START = /^\s*(#{1,6}\s|>|[-*+]\s|\d+[.)]\s|\|)/;

export function insertHardBreaks(content: string): string {
  let fence: string | null = null;
  return content
    .split('\n')
    .map((line) => {
      const marker = FENCE.exec(line)?.[1];
      if (marker) {
        // Fenced code keeps its text verbatim — the code block renderer already
        // preserves newlines, and trailing spaces would end up inside it.
        fence = fence === null ? marker : null;
        return line;
      }
      if (fence !== null) return line;
      if (/^\s*$/.test(line)) return line;
      // Already a hard break (two spaces) or a line continuation (backslash).
      if (/ $/.test(line) || /\\\s*$/.test(line)) return line;
      if (BLOCK_START.test(line)) return line;
      return `${line}  `;
    })
    .join('\n');
}
