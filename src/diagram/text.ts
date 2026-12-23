export const fontFamilies = { hand: 5, code: 3 } as const;

export type Font = keyof typeof fontFamilies;

const lineHeight = 1.25;

const characterWidths: Record<Font, number> = { hand: 0.62, code: 0.6 };

const wideCharacter = /[\u{2e80}-\u{10ffff}]/u;

const tokenPattern = /[\u{2e80}-\u{10ffff}]|[^\s\u{2e80}-\u{10ffff}]+|\s+/gu;

export const measureLine = (text: string, fontSize: number, font: Font) =>
  [...text].reduce(
    (width, character) =>
      width +
      (wideCharacter.test(character) ? 1 : characterWidths[font]) * fontSize,
    0,
  );

export const measureLines = (lines: string[], fontSize: number, font: Font) =>
  Math.max(0, ...lines.map((line) => measureLine(line, fontSize, font)));

export const textHeight = (lines: string[], fontSize: number) =>
  lines.length * fontSize * lineHeight;

export const wrapText = (
  text: string,
  fontSize: number,
  font: Font,
  maxWidth: number,
) =>
  text.split("\n").flatMap((paragraph) => {
    const lines: string[] = [];
    let line = "";
    for (const token of paragraph.match(tokenPattern) ?? []) {
      const candidate = line + token;
      if (line === "" || measureLine(candidate.trimEnd(), fontSize, font) <= maxWidth) {
        line = line === "" ? token.trimStart() : candidate;
        continue;
      }
      lines.push(line.trimEnd());
      line = token.trimStart();
    }
    lines.push(line.trimEnd());
    return lines;
  });
