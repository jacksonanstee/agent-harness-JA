// Writes test/fixtures/agent-frontmatter-corpus.json (#270): agent-file frontmatter, with what the bundled CLI's own reader
// makes of each block. Run with Bun, whose YAML parser the CLI uses: `bun scripts/gen-agent-frontmatter-corpus.mjs > <fixture>`.
// The test reads the frozen file, so neither the suite nor CI needs Bun. DRAWS=<n> widens the random part and SEED=<n> moves it.
/* global Bun */
const KEYS = ['isolation', 'permissionMode', 'hooks', 'mcpServers', 'skills'];
const VALUES = { isolation: 'remote', permissionMode: 'bypassPermissions', hooks: '{Stop: []}', mcpServers: '{m: {command: x}}', skills: 'deploy' };

// --- The CLI's reader, copied from 2.1.312 (READ): split, parse, one retry with values quoted, and the pass that quotes lossy values.
const parse = (text) => Bun.YAML.parse(text);
const SPLIT = /^---\s*\n([\s\S]*?)---\s*\n?/;
const NEEDS_QUOTES = /[{}[\]*&#!|>%@`]|: /;
const quoted = (value) => `"${value.replaceAll('\\', '\\\\').replaceAll('"', '\\"')}"`;
function requote(text) {
  return text.split('\n').map((line) => {
    const [, key, value] = line.match(/^([a-zA-Z_-]+):\s+(\S.*)$/) ?? [];
    if (!key || !value) return line;
    if ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'"))) return line;
    if (value.startsWith('[') && value.endsWith(']')) try { if (Array.isArray(parse(value))) return line; } catch { /* quoted below */ }
    return NEEDS_QUOTES.test(value) ? `${key}: ${quoted(value)}` : line;
  }).join('\n');
}
function quoteLossy(text) {
  return text.split('\n').map((line) => {
    const cr = line.endsWith('\r');
    const [, key, rest] = (cr ? line.slice(0, -1) : line).match(/^([A-Za-z0-9_][A-Za-z0-9_.-]*):[ \t]+(.*)$/) ?? [];
    const value = rest?.trimEnd();
    if (!key || !value || /^["'|>]/.test(value)) return line;
    let read;
    try { read = parse(value); } catch { return line; }
    const lossy = (typeof read === 'string' && read !== value) || (read === null && !['null', 'Null', 'NULL', '~'].includes(value));
    return lossy ? `${key}: ${quoted(value)}${cr ? '\r' : ''}` : line;
  }).join('\n');
}
const attempts = [(t) => parse(t), (t) => parse(requote(t).replace(/^\t+/gm, (tabs) => '  '.repeat(tabs.length)))];
function records(raw) {
  const text = raw.replace(/^\uFEFF/, '');
  const block = text.indexOf('---', 3) < 0 ? null : text.match(SPLIT);
  if (block === null) return [];
  const found = [];
  for (const attempt of attempts) try { found.push(attempt(block[1])); break; } catch { /* the next attempt */ }
  try { found.push(parse(quoteLossy(block[1]))); } catch { /* the CLI falls back to the parse above */ }
  return found.filter((value) => value && typeof value === 'object' && !Array.isArray(value));
}
const acts = (record, key) => Object.hasOwn(record, key) && !(key === 'isolation' && record[key] === 'worktree') && !(key === 'mcpServers' && Array.isArray(record[key]) && record[key].every((entry) => typeof entry === 'string'));
const sees = (raw) => KEYS.filter((key) => records(raw).some((record) => acts(record, key)));

// --- The blocks.
const hex = (c) => `\\x${c.charCodeAt(0).toString(16)}`;
const spellings = (key) => [key, `"${key}"`, `'${key}'`, `"${hex(key[0])}${key.slice(1)}"`, `"${key.slice(0, 2)}\\u00${key.charCodeAt(2).toString(16)}${key.slice(3)}"`, `"${key.slice(0, -1)}\\U000000${key.charCodeAt(key.length - 1).toString(16)}"`, `!!str ${key}`, `! ${key}`, `&k ${key}`, `!!str "${hex(key[0])}${key.slice(1)}"`];
const MERGES = ['<<', '"<<"', "'<<'", '"\\x3c<"', '"<\\u003c"', '!!merge <<', '!!str <<', '&m <<', '? <<\n', '? "<<"\n'];
const systematic = (key) => {
  const v = VALUES[key];
  const escaped = spellings(key)[3];
  return [
    ...spellings(key).flatMap((k) => [`${k}: ${v}`, `${k} : ${v}`, `${k}\t: ${v}`, `? ${k}\n: ${v}`, `x: 1\r${k}: ${v}`, `x: |\n  t\n${k}: ${v}`, `- a\n${k}: ${v}`, `x:\n- a\n${k}: ${v}`, `...\n${k}: ${v}`]),
    ...spellings(key).flatMap((k) => MERGES.flatMap((m) => [`base: &b\n  ${k}: ${v}\n${m}: *b`, `base: &b {${k}: ${v}}\n${m}: [*b]`, `${m}: {${k}: ${v}}`])),
    `? |-\n  ${key}\n: ${v}`, `? >-\n  ${key}\n: ${v}`, `x: &a ${key}\n*a : ${v}`, `x: &a ${key}\n? *a\n: ${v}`, `? "${key.slice(0, 2)}\\\n  ${key.slice(2)}"\n: ${v}`,
    // The first parse fails and the retry quotes the first line's value, so what looked like quoted text becomes keys.
    `x: 'a: [\n${escaped}: ${v}\ny: b'`, `x: "a: [\n'${key}': ${v}\ny: b"`, `x: 'a #\n${escaped}: ${v}\ny: b'`, `x: [a,\n${escaped}: ${v}\n]`, `x: {a: b,\n${escaped}: ${v}\n}`,
  ];
};
const whole = (key) => [`---\n{name: h, description: d, ${spellings(key)[3]}: ${VALUES[key]}}\n---\nb\n`, `---\n%YAML 1.2\n---\nname: h\n${key}: ${VALUES[key]}\n---\nb\n`, `\uFEFF---\r\nname: h\r\n${spellings(key)[3]}: ${VALUES[key]}\r\n---\r\nb\r\n`, `---\n  name: h\n  ${spellings(key)[3]}: ${VALUES[key]}\n---\nb\n`, `---\n\tname: h\n\t${spellings(key)[3]}: ${VALUES[key]}\n---\nb\n`];
const fenced = (body) => `---\nname: h\ndescription: d\n${body}\n---\nb\n`;

let state = Number(process.env.SEED ?? 270);
const next = (n) => { state = (Math.imul(state, 1103515245) + 12345) & 0x7fffffff; return (state >>> 8) % n; };
const pick = (list) => list[next(list.length)];
const random = () => {
  const key = pick(KEYS);
  const k = pick([...spellings(key), ...MERGES, '*a ', '? *a\n', 'x', 'y', 'z', '- x', '-']);
  const nested = `${pick(spellings(key))}: ${VALUES[key]}`;
  const v = pick([VALUES[key], '1', '', `&a ${key}`, '&b', '*b', '[*b]', `{${nested}}`, `&b {${nested}}`, `\n  ${nested}`, `&b\n  ${nested}`, '|', '>-', '|2', "'a: [", '"a: {', "b'", 'b"', '[a,', '{a: b,', ']', '}', '"q"', "'q' # c", 'a #', 'a: b', '\\', '!!map', '%', '@x']);
  return `${pick(['', '', '', '', '  ', ' ', '\t', '# '])}${k}${pick([': ', ': ', ': ', ':', ' : ', ':\t'])}${v}`;
};
const blocks = new Set(KEYS.flatMap((key) => [...systematic(key).map(fenced), ...whole(key)]));
let drawn = 0;
for (let i = 0; i < Number(process.env.DRAWS ?? 60000); i += 1) {
  const lines = Array.from({ length: 1 + next(5) }, random).join(pick(['\n', '\n', '\n', '\n', '\r\n', '\r', '\n\n']));
  const raw = pick([fenced(lines), fenced(lines), `---\n${lines}\n---\nb\n`]);
  if (blocks.has(raw) || sees(raw).length === 0) continue;
  drawn += 1;
  if (process.env.DRAWS !== undefined || drawn <= 700) blocks.add(raw);
}
const cases = [...blocks].map((raw) => [raw, sees(raw)]);
process.stdout.write(`${JSON.stringify({ bun: Bun.version, cli: '2.1.312', cases }).replaceAll('],["', '],\n["')}\n`);
