import { PEM_END_FENCE_SOURCE, PRIVATE_KEY_HEADER_SOURCE } from './pem-continuation.js';
import type { SecretRule } from './types.js';

/**
 * Issue #81: a key glued to a word character (`KEY_ghp_...`, `ghp_..._prod`, two keys in a row) has no `\b` beside it.
 * Dropping `\b` is a decision per family, by what else could look like the bare form:
 * - a prefix nothing else has (`github_pat_`, `xoxb-`, `sk-ant-`, `SG.` with both dots): no boundary at all;
 * - a prefix that also ends ordinary words or ids (`weighs_<sha1>`, `SLOVAKIA...`): the exact form as before, OR the
 *   glued form when the body also has what a random key has and the look-alike lacks (a digit, an upper-case letter);
 * - a shape that a hash or a cache key has (`key-<sha256>`, `TASK<md5>`, `task-<sha256>`): the boundary stays, and the
 *   glued form is a known miss. ADR-0013 and security-model.md section 6 record which.
 */
/** Ahead, within a run of letters and digits: at least one digit and at least one upper-case letter. */
const MIXED = '(?=[A-Za-z]{0,35}[0-9])(?=[a-z0-9]{0,35}[A-Z])';
const exactOrGlued = (prefix: string, body: string): RegExp =>
  new RegExp(`${prefix}${MIXED}${body}|\\b${prefix}${body}\\b`);

/**
 * Stripe: many words end in `sk` or `rk` (`task_test_`, `network_live_`), so a LETTER before the prefix still blocks the
 * match; a digit or underscore there does not, and is redacted with the key. The tail group takes further keys joined
 * on directly: the first body swallows their `sk`.
 */
const stripeKey = (mode: 'live' | 'test'): RegExp =>
  new RegExp(`(?:\\b|[0-9_])[sr]k_${mode}_[A-Za-z0-9]{20,247}(?:_(?:live|test)_[A-Za-z0-9]{20,247}){0,50}`);

/**
 * Secret-detection rules derived from the gitleaks and trufflehog rule sets.
 * Every pattern MUST stay linear-time: single-level bounded quantifiers, no
 * backreferences, no lookbehind — enforced by the ReDoS guard in
 * rules.test.ts. `high`-precision rules are structural (fixed prefix + fixed
 * charset/length) and fire on the pattern alone; `heuristic` rules also
 * require the entropy gate because the shape over-matches.
 *
 * Deliberately NOT included: gitleaks' unanchored `generic-api-key` (a bare
 * long-token match). Its false-positive rate on code-heavy tool output is
 * unacceptable; the keyword-anchored `generic-keyword-secret` below covers the
 * realistic case (ADR-0013).
 */
export const DEFAULT_SECRET_RULES = [
  {
    id: 'aws-access-key-id',
    precision: 'high',
    // Glued: a digit is required (SLOVAKIA, ASIA and ARABIA are words), and never ACCA, which is valid hex.
    rescanInside: true,
    pattern: /(?:AKIA|ASIA|ABIA)(?=[A-Z]{0,15}[0-9])[0-9A-Z]{16}|\b(?:AKIA|ASIA|ABIA|ACCA)[0-9A-Z]{16}\b/,
    description: 'AWS access key id',
  },
  {
    id: 'aws-secret-access-key',
    precision: 'heuristic',
    entropy: 3.5,
    // \s{0,20} not \s{0,3}: column-aligned config assignments routinely pad
    // the delimiter with more than 3 whitespace chars (\s also spans newlines;
    // over-matching is fail-safe for a redactor). Still a single-level bounded
    // quantifier, so linear-time per the file contract. 21+ chars of padding
    // is an accepted known-miss: security-model.md §6 R-12.
    pattern:
      /aws_?secret_?(?:access_?)?key['"]?\s{0,20}[:=]\s{0,20}['"]?([A-Za-z0-9/+=]{40})/i,
    description: 'AWS secret access key (keyword-anchored, entropy-gated)',
  },
  {
    id: 'github-pat',
    precision: 'high',
    rescanInside: true,
    pattern: exactOrGlued('ghp_', '[A-Za-z0-9]{36}'),
    description: 'GitHub personal access token',
  },
  {
    id: 'github-fine-grained-pat',
    precision: 'high',
    rescanInside: true,
    pattern: /github_pat_[A-Za-z0-9_]{82}/,
    description: 'GitHub fine-grained PAT',
  },
  {
    id: 'github-oauth',
    precision: 'high',
    rescanInside: true,
    pattern: exactOrGlued('gho_', '[A-Za-z0-9]{36}'),
    description: 'GitHub OAuth access token',
  },
  {
    id: 'github-app-token',
    precision: 'high',
    rescanInside: true,
    pattern: exactOrGlued('gh[us]_', '[A-Za-z0-9]{36}'),
    description: 'GitHub app / server-to-server token',
  },
  {
    id: 'gitlab-pat',
    precision: 'high',
    // Glued: an upper-case letter is required, so a kebab-case slug (`glpat-rotation-schedule-2024`) is not a key.
    rescanInside: true,
    pattern: /glpat-(?=[a-z0-9_-]{0,19}[A-Z])[A-Za-z0-9_-]{20}|\bglpat-[A-Za-z0-9_-]{20}\b/,
    description: 'GitLab personal access token',
  },
  {
    id: 'slack-token',
    precision: 'high',
    rescanInside: true,
    pattern: /xox[baprs]-[A-Za-z0-9-]{10,72}/,
    description: 'Slack token',
  },
  {
    id: 'slack-webhook',
    precision: 'high',
    pattern: /https:\/\/hooks\.slack\.com\/services\/T[A-Za-z0-9_]{8,12}\/B[A-Za-z0-9_]{8,12}\/[A-Za-z0-9_]{24}/,
    description: 'Slack incoming webhook',
  },
  {
    id: 'stripe-secret-key',
    precision: 'high',
    pattern: stripeKey('live'),
    description: 'Stripe live secret / restricted key',
  },
  {
    id: 'stripe-test-key',
    precision: 'high',
    pattern: stripeKey('test'),
    description: 'Stripe test key',
  },
  {
    id: 'google-api-key',
    precision: 'high',
    // Glued: `AIzaSy`, as issued keys start, because four letters alone turn up inside long base64.
    rescanInside: true,
    pattern: /AIzaSy[0-9A-Za-z_-]{33}|\bAIza[0-9A-Za-z_-]{35}\b/,
    description: 'Google API key',
  },
  {
    id: 'gcp-service-account',
    precision: 'high',
    // Keeps \s{0,3}: this anchors on serialised JSON key files, which
    // serialisers emit with at most one space around the colon — the
    // column-aligned-config scenario behind the \s{0,20} rules doesn't apply.
    pattern: /"private_key_id"\s{0,3}:\s{0,3}"[a-f0-9]{40}"/,
    description: 'GCP service-account private_key_id',
  },
  {
    id: 'openai-api-key',
    precision: 'high',
    rescanInside: true,
    pattern: /sk-(?:proj-)?[A-Za-z0-9_-]{20,160}T3BlbkFJ[A-Za-z0-9_-]{20,160}/,
    description: 'OpenAI project/user API key',
  },
  {
    id: 'openai-legacy-key',
    precision: 'high',
    // Keeps its boundaries: `task-<sha256>` and `disk-<id>` have this shape.
    pattern: /\bsk-[A-Za-z0-9]{48}\b/,
    description: 'OpenAI legacy API key',
  },
  {
    id: 'anthropic-api-key',
    precision: 'high',
    rescanInside: true,
    pattern: /sk-ant-(?:api|admin)[A-Za-z0-9]{2,6}-[A-Za-z0-9_-]{80,120}/,
    description: 'Anthropic API key',
  },
  {
    id: 'npm-access-token',
    precision: 'high',
    rescanInside: true,
    pattern: exactOrGlued('npm_', '[A-Za-z0-9]{36}'),
    description: 'npm access token',
  },
  {
    id: 'pypi-upload-token',
    precision: 'high',
    rescanInside: true,
    pattern: /pypi-AgEIcHlwaS5vcmc[A-Za-z0-9_-]{50,1000}/,
    description: 'PyPI upload token',
  },
  {
    id: 'sendgrid-api-key',
    precision: 'high',
    rescanInside: true,
    pattern: /SG\.[A-Za-z0-9_-]{22}\.[A-Za-z0-9_-]{43}/,
    description: 'SendGrid API key',
  },
  {
    id: 'twilio-api-key',
    precision: 'heuristic',
    entropy: 3.0,
    // Keeps its boundaries: `TASK<md5>` and `SK<sha1>` have this shape.
    pattern: /\bSK[0-9a-fA-F]{32}\b/,
    description: 'Twilio API key (SK + 32 hex; entropy-gated)',
  },
  {
    id: 'mailgun-api-key',
    precision: 'high',
    // Keeps its boundaries: `hotkey-<md5>` and `key-<sha256>` are cache keys.
    pattern: /\bkey-[a-f0-9]{32}\b/,
    description: 'Mailgun API key',
  },
  {
    id: 'jwt',
    precision: 'high',
    pattern: /\beyJ[A-Za-z0-9_-]{10,2000}\.eyJ[A-Za-z0-9_-]{10,2000}\.[A-Za-z0-9_-]{10,2000}\b/,
    // Glued to a word, or joined to the token before it, whose signature's charset swallows this one's header. A search
    // of its own: in one pattern, a glued match takes the start of a real token and leaves its signature. It starts only
    // where `pattern` cannot, or at a hyphen, so a header is rarely read twice. Not `rescanInside`, and the header stops
    // at 300 characters: a run of `eyJ` starts a match at every one, and each start costs its whole header.
    joined: /(?:\B|-)eyJ[A-Za-z0-9_-]{10,300}\.eyJ[A-Za-z0-9_-]{10,2000}\.[A-Za-z0-9_-]{10,2000}(?:\.eyJ[A-Za-z0-9_-]{10,2000}\.[A-Za-z0-9_-]{10,2000}){0,50}/,
    description: 'JSON Web Token',
  },
  {
    id: 'private-key-block',
    precision: 'high',
    // One rule for terminated AND unterminated/oversized blocks: an unbounded
    // lazy body runs to the END fence OR to end-of-input. Splitting this into
    // a separate BEGIN-only "fence" rule leaked the key body when the body
    // exceeded the lazy cap (only the header matched) — see ADR-0013. The
    // body carries NO upper bound (issue #90): a `{0,16384}?` bound made the
    // match FAIL one character past it, so an oversized block, fences and
    // all, passed through raw. Unbounded, the `|$` alternative means a match
    // can never fail once a header is found, so many-header input is linear
    // (each match consumes to the next fence or to end-of-input) and
    // redact()'s MAX_INPUT cap is the total bound.
    // Built from the sources pem-continuation.ts shares with the session's cross-block continuation (#111).
    pattern: new RegExp(`${PRIVATE_KEY_HEADER_SOURCE}[\\s\\S]*?(?:${PEM_END_FENCE_SOURCE}|$)`),
    description: 'PEM private-key block (terminated, unterminated, or oversized)',
  },
  {
    id: 'basic-auth-in-url',
    precision: 'high',
    pattern: /[a-zA-Z][a-zA-Z0-9+.-]{1,20}:\/\/[^/\s:@]{1,64}:[^/\s@]{1,64}@[^\s]{1,256}/,
    description: 'credentials embedded in a URL (user:pass@host)',
  },
  {
    id: 'generic-keyword-secret',
    precision: 'heuristic',
    entropy: 3.5,
    // \s{0,20} for the same aligned-assignment reason (and same R-12
    // known-miss bound) as aws-secret-access-key.
    pattern:
      /(?:api_?key|secret|token|password|passwd|pwd)['"]?\s{0,20}[:=]\s{0,20}['"]([A-Za-z0-9/+_=-]{16,64})['"]/i,
    description: 'keyword-anchored secret assignment (entropy-gated)',
  },
] as const satisfies readonly SecretRule[];
