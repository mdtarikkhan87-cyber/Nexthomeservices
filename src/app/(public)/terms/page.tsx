import type { Metadata } from "next";
import { LegalDocument, LegalSection } from "@/components/legal/LegalDocument";
import { NumberedBlocks, parseNumberedLegalText } from "@/components/legal/NumberedLegalText";
import { TERMS_TEXT } from "@/lib/terms-text";

export const metadata: Metadata = {
  title: "Terms and Conditions | NextHome",
  description: "The terms and conditions that govern your use of NextHome.",
};

// The client's final text, kept verbatim in src/lib/terms-text.ts. This page only
// lays it out; to publish a revision, replace the text there and leave this file alone.
export default function TermsPage() {
  const { intro, sections } = parseNumberedLegalText(TERMS_TEXT);
  return (
    <LegalDocument title="Terms and Conditions">
      <NumberedBlocks blocks={intro} className="leading-relaxed text-[var(--color-text-secondary)]" />
      {sections.map((section) => (
        <LegalSection key={section.heading} heading={section.heading}>
          <NumberedBlocks blocks={section.blocks} />
        </LegalSection>
      ))}
    </LegalDocument>
  );
}
