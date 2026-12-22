import type { ReactNode } from "react";

// Renders long legal text that is numbered the way contracts are ("1. Heading",
// "2.3. Clause", "2.3.1. Sub-clause", "(a) Item"), exactly as supplied.
//
// The wording is never touched: this only decides how each line is laid out.
//   "12. Termination"            -> a section heading
//   "2.3.1. Text"                -> a clause, indented by how deep its number goes
//   "(a) Text"                   -> an item one level inside the clause above
//   a line with no number        -> the next line of the clause above it when it
//                                   follows directly (an address), otherwise a
//                                   paragraph of its own (a blank line before it)
//   text before the first heading -> the introduction
// Email addresses in the text become mailto links; the visible text is unchanged.

type Block =
  | { kind: "clause"; number: string; text: string; extra: string[]; level: number }
  | { kind: "paragraph"; lines: string[]; level: number };

export type ParsedLegalText = {
  intro: Block[];
  sections: { heading: string; blocks: Block[] }[];
};

const HEADING = /^(\d{1,2})\. (\S.*)$/;
const CLAUSE = /^(\d+(?:\.\d+)+\.)(?:\s+(.*))?$/;
const LETTERED = /^(\([a-z]\))\s+(.*)$/;

export function parseNumberedLegalText(raw: string): ParsedLegalText {
  const intro: Block[] = [];
  const sections: ParsedLegalText["sections"] = [];
  let current: Block[] = intro;
  let previousWasBlank = true;

  for (const rawLine of raw.split("\n")) {
    const line = rawLine.trim();
    if (!line) {
      previousWasBlank = true;
      continue;
    }
    const last = current[current.length - 1];

    const heading = HEADING.exec(line);
    if (heading) {
      current = [];
      sections.push({ heading: line, blocks: current });
    } else if (CLAUSE.test(line)) {
      const [, number, text = ""] = CLAUSE.exec(line)!;
      // "2.1." is the top level of a section; each further number part indents one step.
      const level = Math.min(number.split(".").filter(Boolean).length - 2, 4);
      current.push({ kind: "clause", number, text, extra: [], level });
    } else if (LETTERED.test(line)) {
      const [, number, text] = LETTERED.exec(line)!;
      // One step inside the numbered clause above; "(b)" sits beside "(a)", not inside it.
      const sibling = last?.kind === "clause" && last.number.startsWith("(");
      const level = last ? Math.min(sibling ? last.level : last.level + 1, 4) : 0;
      current.push({ kind: "clause", number, text, extra: [], level });
    } else if (last && !previousWasBlank) {
      // The next line of the same block (e.g. the lines of an address).
      if (last.kind === "clause") last.extra.push(line);
      else last.lines.push(line);
    } else {
      const level = last ? (last.kind === "paragraph" ? last.level : Math.max(last.level - 1, 0)) : 0;
      current.push({ kind: "paragraph", lines: [line], level });
    }
    previousWasBlank = false;
  }
  return { intro, sections };
}

// Static class names, so Tailwind can see them. Indent steps are smaller on phones.
const INDENT = ["", "pl-4 sm:pl-8", "pl-8 sm:pl-14", "pl-12 sm:pl-20", "pl-16 sm:pl-24"];

const EMAIL = /([A-Za-z0-9._%+-]+@[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)*\.[A-Za-z]{2,})/g;

function WithEmailLinks({ text }: { text: string }) {
  const parts = text.split(EMAIL);
  return (
    <>
      {parts.map((part, i) =>
        i % 2 === 1 ? (
          <a key={i} href={`mailto:${part}`} className="font-bold text-[var(--color-brand-primary)] hover:underline">
            {part}
          </a>
        ) : (
          part
        ),
      )}
    </>
  );
}

function Lines({ lines }: { lines: string[] }): ReactNode {
  return lines.map((line, i) => (
    <span key={i}>
      {i > 0 && <br />}
      <WithEmailLinks text={line} />
    </span>
  ));
}

// A clause that is only a short title ("Branded Ads", "Verification"), with no
// sentence of its own, reads better in bold.
const isTitleOnly = (text: string) => text.length > 0 && text.length <= 40 && !/[.;:,]$/.test(text);

export function NumberedBlocks({ blocks, className = "" }: { blocks: Block[]; className?: string }) {
  return (
    <div className={`flex flex-col gap-3 ${className}`}>
      {blocks.map((block, i) =>
        block.kind === "paragraph" ? (
          <p key={i} className={INDENT[block.level]}>
            <Lines lines={block.lines} />
          </p>
        ) : (
          <div key={i} className={INDENT[block.level]}>
            <p>
              <span className="font-semibold text-[var(--color-text-primary)]">{block.number}</span>
              {block.text && " "}
              {isTitleOnly(block.text) ? (
                <strong className="font-semibold text-[var(--color-text-primary)]">{block.text}</strong>
              ) : (
                <WithEmailLinks text={block.text} />
              )}
            </p>
            {block.extra.length > 0 && (
              <p className="mt-1">
                <Lines lines={block.extra} />
              </p>
            )}
          </div>
        ),
      )}
    </div>
  );
}
