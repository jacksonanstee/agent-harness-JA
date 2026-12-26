import type { CorpusItem, Defect } from './corpus.js';

export interface Finding {
  file: string;
  startLine: number;
  endLine: number;
  class: string;
  summary: string;
}

/** A finding over more lines than this never counts as a catch, or "the whole file" would always hit. */
export const MAX_FINDING_LINES = 60;

function toFinding(raw: unknown): Finding | null {
  if (typeof raw !== 'object' || raw === null) return null;
  const { file, startLine, endLine = startLine, class: cls, summary = '' } = raw as Record<string, unknown>;
  if (typeof file !== 'string' || typeof cls !== 'string' || typeof summary !== 'string') return null;
  if (!Number.isSafeInteger(startLine) || !Number.isSafeInteger(endLine)) return null;
  return { file, startLine: startLine as number, endLine: endLine as number, class: cls, summary };
}

/** The findings in a reply's last json block, or null when it holds no readable answer. An empty list is an answer. */
export function parseFindings(text: string): Finding[] | null {
  const block = [...text.matchAll(/```json\s*\n([\s\S]*?)```/g)].at(-1)?.[1] ?? text;
  let doc: unknown;
  try {
    doc = JSON.parse(block);
  } catch {
    return null;
  }
  const list = (doc as { findings?: unknown } | null)?.findings;
  if (!Array.isArray(list)) return null;
  const findings = list.map(toFinding);
  return findings.some((f) => f === null) ? null : (findings as Finding[]);
}

export interface Score {
  /** Ids of the item's defects whose file and lines at least one finding hit, whatever class it gave. */
  located: string[];
  /** The located ones that a finding also gave an accepted class. */
  caught: string[];
  /** Findings at no known defect. Nobody has checked them: on a defect item one may well be real. */
  otherFindings: number;
}

/** A hit names the file and overlaps the lines; the class is scored apart. No model judges anything. */
export function scoreFindings(findings: readonly Finding[], item: CorpusItem): Score {
  const at = (f: Finding, d: Defect): boolean =>
    f.endLine - f.startLine < MAX_FINDING_LINES && f.file.replace(/^\.\//, '') === d.file && f.startLine <= d.endLine && f.endLine >= d.startLine;
  return {
    located: item.defects.filter((d) => findings.some((f) => at(f, d))).map((d) => d.id),
    caught: item.defects.filter((d) => findings.some((f) => at(f, d) && d.classes.includes(f.class))).map((d) => d.id),
    otherFindings: findings.filter((f) => !item.defects.some((d) => at(f, d))).length,
  };
}
