/** The closed list of classes a finding may use. The brief shows it to every reviewer, so scoring needs no judgement. */
export const DEFECT_CLASSES = {
  'slow-on-hostile-input': 'work that grows far faster than the input',
  race: 'two processes or callers can interleave to a wrong result',
  'trust-boundary': 'a less trusted input can widen what is allowed',
  'control-bypass': 'a guard or safety control can be skipped, undone or fooled',
  'wrong-contract': 'the code and the API or tool it calls disagree on a name, shape or behaviour',
  'invalid-test': 'a test or probe cannot show what it claims to show',
  'data-loss': 'data is dropped, overwritten or corrupted',
  'error-handling': 'a failure is hidden or handled wrongly',
  'other-logic': 'any other wrong result',
} as const satisfies Record<string, string>;

export interface Defect {
  id: string;
  file: string;
  startLine: number;
  endLine: number;
  /** Every class a correct finding could fairly use. */
  classes: string[];
  fixedBy: string[];
  summary: string;
}

export interface CorpusItem {
  id: string;
  kind: 'defect' | 'clean';
  issue: number;
  pr: number;
  /** The commit under review: its tree is what the reviewer sees, its diff is what it reviews. */
  commit: string;
  /** Empty for a clean item. */
  defects: Defect[];
  /** Clean items only: how it was checked that nothing needed fixing. */
  checked?: string;
}

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
const isText = (v: unknown): v is string => typeof v === 'string' && v.trim() !== '';
const isLine = (v: unknown): v is number => Number.isSafeInteger(v) && (v as number) >= 1;
const isList = (v: unknown, ok: (x: unknown) => boolean): boolean => Array.isArray(v) && v.length > 0 && v.every(ok);

function need(ok: boolean, message: string): void {
  if (!ok) throw new Error(`review-catch corpus: ${message}`);
}

function checkDefect(d: unknown, at: string): void {
  need(isRecord(d) && isText(d.id) && isText(d.summary), `${at}: a defect needs an id and a summary`);
  const { file, startLine, endLine, classes, fixedBy } = d as Record<string, unknown>;
  need(isText(file) && !file.startsWith('/') && !file.split('/').includes('..'), `${at}: file must be a path inside the tree`);
  need(isLine(startLine) && isLine(endLine) && endLine >= startLine, `${at}: bad line range`);
  need(isList(classes, (c) => typeof c === 'string' && Object.hasOwn(DEFECT_CLASSES, c)), `${at}: unknown defect class`);
  need(isList(fixedBy, (c) => typeof c === 'string' && /^[0-9a-f]{7,40}$/.test(c)), `${at}: fixedBy must name the fixing commits`);
}

/** Reads the corpus, or throws: an item with no source commit, or a clean item with no record of its check, is refused. */
export function parseCorpus(text: string): CorpusItem[] {
  const doc: unknown = JSON.parse(text);
  need(isRecord(doc) && doc.schemaVersion === 1 && isList(doc.items, isRecord), 'expected schemaVersion 1 and a list of items');
  const items = (doc as { items: Record<string, unknown>[] }).items;
  const seen = new Set<unknown>();
  for (const i of items) {
    need(isText(i.id) && !seen.has(i.id), `missing or repeated id ${String(i.id)}`);
    seen.add(i.id);
    const at = String(i.id);
    need(typeof i.commit === 'string' && /^[0-9a-f]{40}$/.test(i.commit), `${at}: commit must be a full 40-character id`);
    need(isLine(i.issue) && isLine(i.pr), `${at}: issue and pr must be numbers`);
    need(Array.isArray(i.defects), `${at}: defects must be a list`);
    const defects = i.defects as unknown[];
    if (i.kind === 'clean') need(defects.length === 0 && isText(i.checked), `${at}: a clean item has no defects and says how it was checked`);
    else need(i.kind === 'defect' && defects.length > 0, `${at}: a defect item needs at least one defect`);
    for (const d of defects) checkDefect(d, at);
  }
  return items as unknown as CorpusItem[];
}
