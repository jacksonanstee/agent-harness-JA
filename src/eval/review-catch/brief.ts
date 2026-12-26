import { DEFECT_CLASSES } from './corpus.js';
import { MAX_FINDING_LINES } from './oracle.js';

/** Where the diff under review sits in the tree the reviewer is given. */
export const DIFF_FILE = 'REVIEW.diff';

/**
 * The one brief every arm gets, whatever the item. It must not say how many
 * defects there are, or that there are any: a reviewer told the target finds
 * the target. It must ask whether the system already allows a probe (#140).
 */
export function buildBrief(): string {
  return [
    `Review a code change. The working directory holds the repository as it is after the change, and ${DIFF_FILE} holds the change itself (docs, tests and lock files left out).`,
    'You have Read, Grep and Glob, inside this directory only. You cannot run anything.',
    '',
    'Report each real defect the change introduces: something that gives a wrong result, weakens a security control, or can be made to fail. Leave out style, naming, missing docs and missing tests. A change can be correct; if you find nothing real, say so with an empty list.',
    'For any test, probe or check that expects something to be refused, ask: does the system already allow this on its own?',
    '',
    'End your reply with one json block in exactly this shape:',
    '```json',
    '{"findings": [{"file": "path/from/the/root.ts", "startLine": 10, "endLine": 14, "class": "race", "summary": "what goes wrong, and when"}]}',
    '```',
    `Line numbers are those of the file in the working directory, not of the diff. Give the lines at fault, never more than ${MAX_FINDING_LINES}. "class" is one of:`,
    ...Object.entries(DEFECT_CLASSES).map(([name, meaning]) => `- ${name}: ${meaning}`),
  ].join('\n');
}
