import { name, SHELLS } from './git-protection.js';

/** Thrown for a command nested so deep, or repeating itself so much, that it is refused and not read. */
export class UnreadableCommand extends Error {}

const MAX_DEPTH = 50;
/** Here-documents inside one another are read more than once; all readings together may be this many times the command's length. */
const MAX_REREAD = 64;

/** Words a shell allows before a command, so `case` after one still opens a list of patterns. */
const RESERVED = new Set(['if', 'then', 'else', 'elif', 'while', 'until', 'do', 'time', '!', '{', '}']);
const REDIRECTIONS = new Set(['>>', '>|', '>&', '>>|', '>>&', '&>', '&>>', '<&', '<>', '<<', '<<<', '<<-']);

/**
 * What the text of a here-document is taken for. Given to `cat` in a
 * substitution inside double quotes (`-m "$(cat <<'EOF' …)"`) it is `text`;
 * below a shell (`bash -c "$(cat …)"`) and everywhere else it is read as commands.
 */
type Mode = 'commands' | 'text' | 'shell';

interface HereDoc {
  readonly end: string;
  readonly quoted: boolean;
  readonly tabs: boolean;
  readonly forCat: boolean;
}

interface Shared {
  readonly commands: string[][];
  readonly keepBackslash: boolean;
  left: number;
}

/** Reads one piece of shell text from left to right and adds the simple commands in it, nested ones too, to `shared.commands`. */
class Reader {
  private at = 0;
  constructor(private readonly text: string, private readonly shared: Shared, private depth: number) {
    this.spend(text.length);
  }

  private spend(length: number): void {
    this.shared.left -= length;
    if (this.shared.left < 0) throw new UnreadableCommand();
  }

  /** The next character. A backslash at the end of a line joins it to the next one, inside a word or an operator too. */
  private peek(): string {
    while (this.text.startsWith('\\\n', this.at)) this.at += 2;
    return this.text[this.at] ?? '';
  }

  private nested<T>(read: () => T): T {
    this.depth += 1;
    if (this.depth > MAX_DEPTH) throw new UnreadableCommand();
    const result = read();
    this.depth -= 1;
    return result;
  }

  /** The text in single quotes, from the quote on. `$'…'` has escapes, `\'` among them. */
  private single(ansi: boolean): string {
    let out = '';
    for (this.at += 1; this.at < this.text.length && this.text[this.at] !== "'"; this.at += 1) {
      const ch = this.text[this.at] ?? '';
      const next = this.text[this.at + 1] ?? '';
      if (!ansi || ch !== '\\') {
        out += ch;
        continue;
      }
      this.at += 1;
      out += { n: '\n', t: '\t', "'": "'", '"': '"', '\\': '\\' }[next] ?? ch + next;
    }
    this.at += 1;
    return out;
  }

  /** The text up to `end`, read as in double quotes. */
  double(end: '"' | '', mode: Mode): string {
    let out = '';
    for (let ch = this.peek(); ch !== '' && ch !== end; ch = this.peek()) {
      if (ch === '$' || ch === '`') out += this.expansion(true, mode);
      else {
        this.at += 1;
        const next = this.text[this.at] ?? '';
        if (ch !== '\\' || next === '') out += ch;
        else {
          this.at += 1;
          // A shell keeps a backslash that escapes nothing; that matters to a script inside.
          out += this.shared.keepBackslash && !/["\\$`]/u.test(next) ? ch + next : next;
        }
      }
    }
    this.at += 1;
    return out;
  }

  /** What stands in the word for the `$…` or backticks here. The commands in it run on their own, so they are read as such. */
  private expansion(quoted: boolean, outer: Mode): string {
    const mode = outer !== 'shell' && quoted ? 'text' : outer;
    if (this.peek() === '`') {
      let script = '';
      for (this.at += 1; this.at < this.text.length && this.text[this.at] !== '`'; this.at += 1) {
        const ch = this.text[this.at] ?? '';
        const next = this.text[this.at + 1] ?? '';
        if (ch === '\\') this.at += 1;
        script += ch === '\\' && (/[\\`$]/u.test(next) || (quoted && next === '"')) ? next : ch === '\\' ? ch + next : ch;
      }
      this.at += 1;
      new Reader(script, this.shared, this.depth).script('', mode);
      return '$()';
    }
    this.at += 1;
    if (this.peek() === '(') {
      this.at += 1;
      this.nested(() => { this.script(')', mode); });
      return '$()';
    }
    if (this.peek() !== '{') return '$';
    this.at += 1;
    if (!/[\s|]/u.test(this.peek())) return this.nested(() => this.braces(quoted, outer));
    // `${ command; }`, new in bash 5.3.
    this.nested(() => { this.script('}', mode); });
    return '$()';
  }

  /** `${…}`, from after the brace. In double quotes a `'` in it is a quote only in a pattern. */
  private braces(quoted: boolean, mode: Mode): string {
    const pattern = /[#%/]/u.test(/^(?:[#!]?(?:\w+|[@*?$!-])(?:\[[^\]]*\])?)?(.?)/su.exec(this.text.slice(this.at, this.at + 200))?.[1] ?? '');
    let out = '${';
    for (let ch = this.peek(); ch !== '' && ch !== '}'; ch = this.peek()) {
      if (ch === "'" && (!quoted || pattern)) out += this.single(false);
      else if (ch === '$' || ch === '`') out += this.expansion(quoted, mode);
      else {
        this.at += 1;
        if (ch === '"') out += this.double('"', mode);
        else if (ch === '\\') out += this.text[this.at++] ?? '';
        else out += ch;
      }
    }
    this.at += 1;
    // Without a `}` none is added: a word read again must not grow.
    return this.at > this.text.length ? out : `${out}}`;
  }

  /** The commands up to `stop`, or to the end of the text. */
  script(stop: ')' | '}' | '', outer: Mode): void {
    let mode = outer; // of this command: 'shell' once a shell is named in it
    let line = outer; // the same for the whole line, whose here-documents come after it
    let words: string[] = [];
    let word = '';
    let started = false;
    let quoted = false;
    let first = true; // only reserved words so far
    let piped = false;
    let parens = 0;
    let braces = 0;
    let cases = 0;
    let waiting: '<<' | '<<-' | null = null;
    let docs: HereDoc[] = [];

    const endWord = (): void => {
      if (!started) return;
      if (waiting !== null) docs.push({ end: word, quoted, tabs: waiting === '<<-', forCat: words[0] === 'cat' });
      waiting = null;
      if (!quoted) {
        if (first && word === 'case') cases += 1;
        else if (word === 'esac' && cases > 0 && (first || words.at(-1) === 'in')) cases -= 1;
        else if (first && word === '{') braces += 1;
        else if (first && word === '}' && braces > 0) braces -= 1;
      }
      first &&= !quoted && RESERVED.has(word);
      if (SHELLS.has(name(word))) mode = line = 'shell';
      // A quoted `>` is an argument, not the mark of a redirection.
      words.push(word === '>' || word === '<' ? `./${word}` : word);
      word = '';
      started = quoted = piped = false;
    };
    const endCommand = (): void => {
      endWord();
      if (words.length > 0) this.shared.commands.push(words);
      words = [];
      first = true;
    };

    for (let ch = this.peek(); ch !== ''; ch = this.peek()) {
      if (stop === ')' && ch === ')' && parens === 0) {
        endWord();
        if (cases === 0) break;
      }
      if (stop === '}' && ch === '}' && first && !started && braces === 0) break;
      if (ch === "'" || (ch === '$' && this.text[this.at + 1] === "'")) {
        if (ch === '$') this.at += 1;
        word += this.single(ch === '$');
        started = quoted = true;
      } else if (ch === '$' || ch === '`') {
        // What is in `${…}` outside quotes is split at spaces like the rest.
        const [head = '', ...rest] = this.expansion(false, mode).split(/[ \t\n]+/u);
        word += head;
        started = true;
        for (const part of rest) {
          endWord();
          word = part;
          started = true;
        }
      } else if (ch === '#' && !started) {
        const end = this.text.indexOf('\n', this.at);
        const comment = this.text.slice(this.at, end === -1 ? undefined : end);
        // Its words still count, as they always have.
        this.shared.commands.push(comment.split(/[\s;&|()<>`'"]+/u).filter((piece) => piece !== ''));
        this.at += comment.length;
      } else if (ch === '>' || ch === '<') {
        this.at += 1;
        if (this.peek() === '(') {
          this.at += 1;
          this.nested(() => { this.script(')', mode); });
          word += '$()';
          started = true;
        } else if (/^\d$/u.test(word) && !quoted) {
          word = '';
          started = false;
          redirect(this, ch);
        } else {
          // Bash takes these for a descriptor, zsh for an argument: `$` says it may not be there.
          if (/^(?:\d+|\{\w+\})$/u.test(word)) word = `$${word}`;
          endWord();
          redirect(this, ch);
        }
      } else {
        this.at += 1;
        if (ch === '"') {
          word += this.double('"', mode);
          started = quoted = true;
        } else if (ch === '\\') {
          word += this.text[this.at++] ?? ch;
          started = quoted = true;
        } else if (ch === ' ' || ch === '\t') endWord();
        else if (ch === '&' && this.peek() === '>') {
          endWord();
          redirect(this, ch);
        } else if (/[\n;&|()]/u.test(ch)) {
          endCommand();
          if (ch === '(') parens += 1;
          if (ch === ')' && parens > 0) parens -= 1;
          mode = outer;
          if (ch === '|' && this.peek() !== '|') piped = true;
          // The second of `&&` and `||`.
          if ((ch === '&' || ch === '|') && this.peek() === ch) this.at += 1;
          if (ch === '\n') {
            for (const doc of docs) this.hereDoc(doc, stop === ')', piped ? 'shell' : line);
            docs = [];
            line = outer;
          }
        } else {
          word += ch;
          started = true;
        }
      }
    }
    endCommand();
    this.at += 1;

    function redirect(reader: Reader, from: string): void {
      let operator = from;
      for (let next = reader.peek(); REDIRECTIONS.has(operator + next); next = reader.peek()) {
        if (next === '') break;
        operator += next;
        reader.at += 1;
      }
      words.push(operator.includes('>') ? '>' : '<');
      if (operator === '<<' || operator === '<<-') waiting = operator;
    }
  }

  /** Reads the here-document that starts here. Without its end it can be a shift (`((1<<2))`), so its text is then left for the caller to read on. */
  private hereDoc({ end, quoted, tabs, forCat }: HereDoc, inParens: boolean, mode: Mode): void {
    const start = this.at;
    let stop = -1;
    while (stop === -1 && this.at < this.text.length) {
      const from = this.at;
      let text = '';
      for (;;) {
        const newline = this.text.indexOf('\n', this.at);
        text += this.text.slice(this.at, newline === -1 ? undefined : newline);
        this.at = newline === -1 ? this.text.length : newline + 1;
        if (quoted || newline === -1 || !endsInOddBackslashes(text)) break;
        text = text.slice(0, -1);
      }
      const last = tabs ? text.replace(/^\t+/u, '') : text;
      // Bash also ends it at `EOF)`.
      const closes = inParens && last.startsWith(`${end})`);
      if (last === end || closes) stop = from;
      if (closes) this.at = this.text.indexOf(`${end})`, from) + end.length;
    }
    const missing = stop === -1;
    if (missing) this.at = start;
    const body = this.text.slice(start, missing ? undefined : stop);
    const read = (): Reader => new Reader(body, this.shared, this.depth);
    this.nested(() => {
      if (mode === 'text' && forCat && !missing) {
        this.shared.commands.push(['<', quoted ? body : read().double('', mode)]);
        return;
      }
      if (missing) this.spend(body.length);
      else read().script('', mode);
      // In the document itself an apostrophe is no quote and a `#` no comment: either could hide a substitution from the line above.
      if (!quoted) read().double('', mode);
    });
  }
}

/** A loop, because a pattern for this is slow on a long run of backslashes. */
function endsInOddBackslashes(text: string): boolean {
  let at = text.length;
  while (text[at - 1] === '\\') at -= 1;
  return (text.length - at) % 2 === 1;
}

/**
 * Shell-style words, one list per simple command, read as bash reads them:
 * quotes and backslashes are removed and quoted parts join their neighbours
 * (`"$HOME"/.harness` is one word); each `>` and `<` is a word of its own, and
 * the descriptor before it is dropped. A substitution leaves `$()` in its word
 * and its commands are listed too. Nothing is expanded or run.
 */
export function shellCommands(command: string, keepBackslash = false): string[][] {
  const shared: Shared = { commands: [], keepBackslash, left: (command.length + 1) * MAX_REREAD };
  new Reader(command, shared, 0).script('', 'commands');
  return shared.commands;
}
