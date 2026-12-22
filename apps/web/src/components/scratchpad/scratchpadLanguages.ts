import type { SupportedLanguages } from "@pierre/diffs";
import { msg } from "gt-react";

export interface ScratchpadLanguageEntry {
  readonly id: SupportedLanguages;
  /** Resolve with `useMessages()`: plain text is translated, language names stay as they are. */
  readonly label: string;
  /** What "Save as…" suggests after the dot. */
  readonly extension: string;
}

const MARKDOWN: ScratchpadLanguageEntry = { id: "markdown", label: "Markdown", extension: "md" };

export const SCRATCHPAD_LANGUAGES: ReadonlyArray<ScratchpadLanguageEntry> = [
  MARKDOWN,
  { id: "text", label: msg("Plain text"), extension: "txt" },
  { id: "typescript", label: "TypeScript", extension: "ts" },
  { id: "tsx", label: "TSX", extension: "tsx" },
  { id: "javascript", label: "JavaScript", extension: "js" },
  { id: "json", label: "JSON", extension: "json" },
  { id: "yaml", label: "YAML", extension: "yaml" },
  { id: "python", label: "Python", extension: "py" },
  { id: "go", label: "Go", extension: "go" },
  { id: "rust", label: "Rust", extension: "rs" },
  { id: "sql", label: "SQL", extension: "sql" },
  // oxlint-disable-next-line t3code/no-untranslated-copy -- code language name
  { id: "shellscript", label: "Shell", extension: "sh" },
  { id: "html", label: "HTML", extension: "html" },
  { id: "css", label: "CSS", extension: "css" },
  { id: "java", label: "Java", extension: "java" },
  { id: "kotlin", label: "Kotlin", extension: "kt" },
  { id: "swift", label: "Swift", extension: "swift" },
  { id: "ruby", label: "Ruby", extension: "rb" },
  { id: "c", label: "C", extension: "c" },
  { id: "cpp", label: "C++", extension: "cpp" },
  { id: "csharp", label: "C#", extension: "cs" },
  { id: "toml", label: "TOML", extension: "toml" },
  { id: "xml", label: "XML", extension: "xml" },
  { id: "dockerfile", label: "Dockerfile", extension: "Dockerfile" },
];

/** A language this list does not have, such as one another client stored, shows as Markdown. */
export function scratchpadLanguage(id: string): ScratchpadLanguageEntry {
  return SCRATCHPAD_LANGUAGES.find((entry) => entry.id === id) ?? MARKDOWN;
}
