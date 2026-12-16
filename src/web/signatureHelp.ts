import type { SignatureHelp, SignatureInformation } from "vscode-languageserver-types";
import { Udo, UdoType } from "./parser";

// Port of csound-lsp/src/signature_help.rs: keep the two in step.
// Signature help: the opcode called at the cursor, the argument being typed,
// and the signatures of the opcode from the UDOs, the manual or the Csound listing.

// lines read before the cursor: a call can be split over lines (`\`, or inside its parentheses)
const WINDOW_LINES = 20;
// overloads listed by Csound can be dozens (arithmetic, casts)
const MAX_SIGNATURES = 20;
// single type letters of variables and signatures
const RATES = "aikSfw";
// optional inputs of an opcode entry (o p q v j h at i-time, O J V P at k-rate)
const OPTIONAL_TYPES = "opqvjhOJVP";
// inputs that take any number of arguments
const VARIADIC_TYPES = "mMNnWyzZ*.";

// statement words that have a manual page but take no arguments list
const KEYWORDS = [
    "instr", "endin", "opcode", "endop", "struct", "if", "elseif", "else", "endif", "fi",
    "then", "ithen", "kthen", "while", "until", "do", "od", "switch", "case", "default", "endsw", "for"
];

export interface Call {
    name: string;
    // index of the argument at the cursor
    active: number;
    // rate of the first output, to pick the overload (`kres` -> k)
    outputRate: string | undefined;
}

export interface Sig {
    label: string;
    // [start, end) of the parameters in the label
    params: [number, number][];
    // the last parameter repeats
    variadic: boolean;
    outputRate: string | undefined;
}

// The text the call is looked for in: the current line up to the cursor and the lines before it.
export function windowBefore(text: string, offset: number): string {
    const head = text.slice(0, offset);
    let start = head.length;
    for (let i = 0; i <= WINDOW_LINES; i++) {
        if (start === 0) { return head; }
        const newline = head.lastIndexOf("\n", start - 1);
        if (newline < 0) { return head; }
        start = newline;
    }
    return head.slice(start + 1);
}

function isWordChar(c: string | undefined): boolean {
    return c !== undefined && /[A-Za-z0-9_.:$]/.test(c);
}

function isNameChar(c: string | undefined): boolean {
    return c !== undefined && /[A-Za-z0-9_]/.test(c);
}

function isWhitespace(c: string): boolean {
    return /\s/.test(c);
}

// `aout` -> a, `gkx` -> k, `sig:a` -> a, `k[]` -> k; undefined for struct types and unknown names
export function rateOf(word: string): string | undefined {
    word = word.trim().replace(/^\[+/, "");
    const colon = word.indexOf(":");
    if (colon >= 0) {
        const type = word.slice(colon + 1).trim().replace(/(\[\])+$/, "");
        return type.length === 1 && RATES.includes(type) ? type : undefined;
    }
    if (word.length === 0) { return undefined; }
    const rate = word[0] === "g" ? word[1] : word[0];
    return rate !== undefined && RATES.includes(rate) ? rate : undefined;
}

type Tok =
    | { kind: "word", text: string, end: number }
    | { kind: "comma" }
    | { kind: "eq" }
    | { kind: "group" }
    | { kind: "other" };

interface Frame {
    paren: boolean;
    name: string | undefined;
    rate: string | undefined;
    commas: number;
}

function skipUntil(s: string, from: number, end: string): number | undefined {
    const at = s.indexOf(end, from);
    return at < 0 ? undefined : at + end.length;
}

// `oscili:a` -> [oscili, a]
function splitTypedName(word: string): [string, string | undefined] {
    const colon = word.indexOf(":");
    return colon < 0 ? [word, undefined] : [word.slice(0, colon), rateOf(word.slice(colon))];
}

function firstOutputRate(tokens: Tok[]): string | undefined {
    const word = tokens.find(t => t.kind === "word");
    return word && word.kind === "word" ? rateOf(word.text) : undefined;
}

// `outs [, outs] =`, the outputs of a call written as `out = opcode(...)`
function assignmentOutputs(tokens: Tok[]): string | undefined {
    if (tokens.length === 0 || tokens[tokens.length - 1].kind !== "eq") { return undefined; }
    const outputs = tokens.slice(0, -1);
    if (!outputs.every(t => t.kind === "word" || t.kind === "comma" || t.kind === "group")) { return undefined; }
    return firstOutputRate(outputs);
}

// The opcode called at the end of `before` and the index of the argument there.
// `isOpcode` tells the opcode names from variables, for the classic form `aout oscili kamp, kcps`.
export function callAt(before: string, isOpcode: (name: string) => boolean): Call | undefined {
    const known = (name: string) => !KEYWORDS.includes(name) && isOpcode(name);
    const stack: Frame[] = [];
    // tokens of the statement, outside parentheses and brackets
    let tokens: Tok[] = [];
    // last word at any depth, the name of a call when `(` follows it
    let lastWord: [string, number] | undefined = undefined;
    // last character outside comments, to tell a call continuing on the next line from an unfinished line
    let lastChar: string | undefined = undefined;
    let i = 0;

    while (i < before.length) {
        const c = before[i];
        const next = before[i + 1];

        if (c === "\"") {
            let j = i + 1;
            for (;;) {
                if (j >= before.length) { return undefined; } // cursor in a string
                if (before[j] === "\\") { j += 2; }
                else if (before[j] === "\"") { break; }
                else { j += 1; }
            }
            if (stack.length === 0) { tokens.push({ kind: "other" }); }
            lastChar = "\"";
            i = j + 1;
            continue;
        }
        if (c === "{" && next === "{") {
            const end = skipUntil(before, i + 2, "}}");
            if (end === undefined) { return undefined; }
            if (stack.length === 0) { tokens.push({ kind: "other" }); }
            lastChar = "}";
            i = end;
            continue;
        }
        if (c === ";" || (c === "/" && next === "/")) {
            const newline = before.indexOf("\n", i);
            if (newline < 0) { return undefined; } // cursor in a comment
            i = newline;
            continue;
        }
        if (c === "/" && next === "*") {
            const end = skipUntil(before, i + 2, "*/");
            if (end === undefined) { return undefined; }
            i = end;
            continue;
        }
        if (c === "\\") {
            // line continuation
            const rest = before.slice(i + 1);
            const blank = rest.length - rest.replace(/^[ \t\r]+/, "").length;
            if (rest[blank] === "\n") {
                i += 1 + blank + 1;
                continue;
            }
            if (stack.length === 0) { tokens.push({ kind: "other" }); }
        } else if (c === "\n") {
            // a new statement, unless a call goes on after `(`, `[` or `,`
            if (stack.length === 0 || !(lastChar === "(" || lastChar === "[" || lastChar === ",")) {
                stack.length = 0;
                tokens = [];
                lastWord = undefined;
            }
        } else if (c === "(") {
            const named: [string, number] | undefined = lastWord !== undefined && lastWord[1] === i ? lastWord : undefined;
            lastWord = undefined;
            let name: string | undefined = undefined;
            let rate: string | undefined = undefined;
            if (named) {
                if (stack.length === 0) { tokens.pop(); }
                [name, rate] = splitTypedName(named[0]);
            }
            if (stack.length === 0) { rate = rate ?? assignmentOutputs(tokens); }
            stack.push({ paren: true, name, rate, commas: 0 });
        } else if (c === "[") {
            stack.push({ paren: false, name: undefined, rate: undefined, commas: 0 });
        } else if (c === ")" || c === "]") {
            const top = stack[stack.length - 1];
            if (top && top.paren === (c === ")")) {
                stack.pop();
                if (stack.length === 0) { tokens.push({ kind: "group" }); }
            }
        } else if (c === ",") {
            if (stack.length > 0) { stack[stack.length - 1].commas += 1; }
            else { tokens.push({ kind: "comma" }); }
        } else if (c === "=" || c === "<" || c === ">" || c === "!") {
            const double = next === "=";
            if (stack.length === 0) {
                tokens.push(c === "=" && !double ? { kind: "eq" } : { kind: "other" });
            }
            lastChar = c;
            i += double ? 2 : 1;
            continue;
        } else if (isWordChar(c)) {
            let end = i;
            while (end < before.length && isWordChar(before[end])) { end++; }
            const word = before.slice(i, end);
            if (stack.length === 0) { tokens.push({ kind: "word", text: word, end }); }
            lastWord = [word, end];
            lastChar = before[end - 1];
            i = end;
            continue;
        } else if (!isWhitespace(c)) {
            if (stack.length === 0) { tokens.push({ kind: "other" }); }
        }
        if (!isWhitespace(c)) { lastChar = c; }
        i += 1;
    }

    // innermost call of a known opcode: `oscili(abs(|` is in abs
    for (let f = stack.length - 1; f >= 0; f--) {
        const frame = stack[f];
        if (frame.paren && frame.name !== undefined && known(frame.name)) {
            return { name: frame.name, active: frame.commas, outputRate: frame.rate };
        }
    }

    // classic form: `outputs opcode inputs`
    const position = tokens.findIndex(t => t.kind === "word" && known(t.text));
    if (position < 0) { return undefined; }
    if (!tokens.slice(0, position).every(t => t.kind === "word" || t.kind === "comma" || t.kind === "group")) {
        return undefined;
    }
    const opcode = tokens[position];
    if (opcode.kind !== "word") { return undefined; }
    // still typing the name: completion's turn
    if (opcode.end === before.length) { return undefined; }
    const active = tokens.slice(position + 1).filter(t => t.kind === "comma").length;
    return { name: opcode.text, active, outputRate: firstOutputRate(tokens.slice(0, position)) };
}

// Parameters of `xamp, xcps[, ifn, iphs]`, as [start, end) shifted by `base`.
function parseParams(args: string, base: number): [[number, number][], boolean] {
    const params: [number, number][] = [];
    let variadic = false;
    const segments: [number, number][] = [];
    let depth = 0;
    let start = 0;
    for (let i = 0; i < args.length; i++) {
        const c = args[i];
        if (c === "(" || c === "{") { depth++; }
        else if (c === ")" || c === "}") { depth--; }
        else if (c === "," && depth === 0) {
            segments.push([start, i]);
            start = i + 1;
        }
    }
    segments.push([start, args.length]);

    for (let [s, e] of segments) {
        const dots = args.slice(s, e).indexOf("...");
        if (dots >= 0) {
            variadic = true;
            e = s + dots;
        }
        while (s < e && (isWhitespace(args[s]) || args[s] === "[")) { s++; }
        while (s < e && !args.slice(s, e).endsWith("[]") && (isWhitespace(args[e - 1]) || args[e - 1] === "[" || args[e - 1] === "]")) { e--; }
        if (s < e) { params.push([base + s, base + e]); }
    }
    return [params, variadic];
}

// the first occurrence of `name` as a whole word
function findName(line: string, name: string): number | undefined {
    let at = line.indexOf(name);
    while (at >= 0) {
        if (!isNameChar(line[at - 1]) && !isNameChar(line[at + name.length])) { return at; }
        at = line.indexOf(name, at + 1);
    }
    return undefined;
}

// One line of a syntax block: `ares = oscili(xamp, xcps[, ifn, iphs])`,
// `kres:k = opcode:k(...)` or `ares oscili xamp, xcps[, ifn, iphs]`.
export function parseSyntaxLine(name: string, line: string): Sig | undefined {
    const label = line.split(/\s+/).filter(w => w.length > 0).join(" ");
    const at = findName(label, name);
    if (at === undefined) { return undefined; }
    const after = label.slice(at + name.length);
    let typed = 0;
    if (after.startsWith(":")) {
        typed = 1;
        while (isNameChar(after[typed])) { typed++; }
    }

    let outputs: string;
    let argsStart: number;
    let argsEnd: number;
    if (after[typed] === "(") {
        const open = at + name.length + typed;
        const close = label.lastIndexOf(")");
        if (close <= open) { return undefined; }
        outputs = label.slice(0, at).trim().replace(/=$/, "").trim();
        argsStart = open + 1;
        argsEnd = close;
    } else if (typed === 0 && (after.length === 0 || after.startsWith(" "))) {
        outputs = label.slice(0, at).trim();
        argsStart = Math.min(at + name.length + 1, label.length);
        argsEnd = label.length;
    } else {
        return undefined;
    }

    const [params, variadic] = parseParams(label.slice(argsStart, argsEnd), argsStart);
    return { label, params, variadic, outputRate: rateOf(outputs.split(",")[0]) };
}

// Code lines of the `## Syntax` section of a manual (or plugin) page, continuations joined:
// [Modern tab or untabbed blocks, Classic tab].
function syntaxLines(page: string): [string[], string[]] {
    const main: string[] = [];
    const classic: string[] = [];
    const lines = page.split("\n");
    let i = lines.findIndex(l => l.trimStart().startsWith("## Syntax"));
    if (i < 0) { return [main, classic]; }

    let inClassic = false;
    let inFence = false;
    let pending = "";
    for (i += 1; i < lines.length; i++) {
        if (lines[i].trimStart().startsWith("#")) { break; }
        const line = lines[i].trim();
        if (line.startsWith("=== ")) {
            inClassic = line.slice(4) === "\"Classic\"";
            continue;
        }
        if (line.startsWith("```")) {
            inFence = !inFence;
            continue;
        }
        if (!inFence) { continue; }
        const code = line.split(";")[0].trimEnd();
        if (code.endsWith("\\")) {
            pending += code.slice(0, -1) + " ";
        } else {
            pending += code;
            (inClassic ? classic : main).push(pending);
            pending = "";
        }
    }
    return [main, classic];
}

// The opcode called in a modern syntax line: `ar = atsadd(` -> atsadd
function callName(line: string): string | undefined {
    const open = line.indexOf("(");
    if (open < 0) { return undefined; }
    const head = line.slice(0, open);
    let wordStart = head.length;
    while (wordStart > 0 && (isNameChar(head[wordStart - 1]) || head[wordStart - 1] === ":")) { wordStart--; }
    const before = head.slice(0, wordStart).trimEnd();
    if (!(before.length === 0 || before.endsWith("="))) { return undefined; }
    const name = head.slice(wordStart).split(":")[0];
    return /^[A-Za-z_]/.test(name) ? name : undefined;
}

function signaturesOf(name: string, lines: string[]): Sig[] {
    const sigs: Sig[] = [];
    for (const line of lines) {
        const sig = parseSyntaxLine(name, line);
        if (sig && !sigs.some(s => s.label === sig.label)) { sigs.push(sig); }
    }
    return sigs;
}

// The opcodes documented on a page and their signatures. A page can document several opcodes (harmon2, harmon3, ...)
// and name them differently from its file (ATSadd.md: `atsadd(` in the Modern tab, `ATSadd` in the Classic one);
// the Modern signatures come first, the Classic ones only for names the Modern tab lacks.
export function pageSignatures(pageName: string, page: string): [string, Sig[]][] {
    const [main, classic] = syntaxLines(page);
    const names = [pageName];
    for (const line of main) {
        const name = callName(line);
        if (name !== undefined && !names.includes(name)) { names.push(name); }
    }
    const found: [string, Sig[]][] = [];
    for (const name of names) {
        let sigs = signaturesOf(name, main);
        if (sigs.length === 0) { sigs = signaturesOf(name, classic); }
        if (sigs.length > 0) { found.push([name, sigs]); }
    }
    return found;
}

// opcode -> signatures, from pages given as [page name, page]; a name keeps the signatures of its first page
export function signatureIndex(pages: Iterable<[string, string]>): Map<string, Sig[]> {
    const index = new Map<string, Sig[]>();
    for (const [pageName, page] of pages) {
        for (const [name, sigs] of pageSignatures(pageName, page)) {
            if (!index.has(name)) { index.set(name, sigs); }
        }
    }
    return index;
}

// `kki[]o` -> k, k, i[], o; `:Complex;[]` -> Complex[]; `(null)` -> nothing
function typeTokens(types: string): string[] {
    if (types === "(null)") { return []; }
    const tokens: string[] = [];
    let rest = types;
    while (rest.length > 0) {
        if (rest.startsWith("[]")) {
            if (tokens.length > 0) { tokens[tokens.length - 1] += "[]"; }
            rest = rest.slice(2);
        } else if (rest[0] === ":") {
            let end = rest.indexOf(";");
            if (end < 0) { end = rest.length; }
            tokens.push(rest.slice(1, end));
            rest = rest.slice(end + 1);
        } else {
            tokens.push(rest[0]);
            rest = rest.slice(1);
        }
    }
    return tokens;
}

// A signature listed by Csound or written in a legacy UDO: `a = oscili(k, k, [j], [o])`.
export function typedSignature(name: string, outputs: string, inputs: string): Sig {
    const outs = typeTokens(outputs);
    let label = outs.length > 0 ? `${outs.join(", ")} = ` : "";
    label += `${name}(`;

    const params: [number, number][] = [];
    let variadic = false;
    typeTokens(inputs).forEach((token, i) => {
        if (i > 0) { label += ", "; }
        let shown = token;
        if (token.length === 1 && OPTIONAL_TYPES.includes(token)) {
            shown = `[${token}]`;
        } else if (token.length === 1 && VARIADIC_TYPES.includes(token)) {
            variadic = true;
            shown = `${token}...`;
        }
        params.push([label.length, label.length + shown.length]);
        label += shown;
    });
    label += ")";

    return { label, params, variadic, outputRate: outs.length > 0 ? rateOf(outs[0]) : undefined };
}

export function typedSignatures(name: string, listed: [string, string][]): Sig[] {
    const sigs: Sig[] = [];
    for (const [outputs, inputs] of listed) {
        const sig = typedSignature(name, outputs, inputs);
        if (!sigs.some(s => s.label === sig.label)) { sigs.push(sig); }
    }
    return sigs;
}

function stripParens(s: string): string {
    s = s.trim();
    return s.startsWith("(") && s.endsWith(")") ? s.slice(1, -1).trim() : s;
}

export function udoSignature(name: string, udo: Udo): Sig {
    switch (udo.udoType) {
        case UdoType.modern: {
            const inputs = stripParens(udo.inputsText);
            const outputs = stripParens(udo.outputsText);
            const label = `${name}(${inputs}):${outputs}`;
            const [params, variadic] = parseParams(inputs, name.length + 1);
            return { label, params, variadic, outputRate: rateOf(outputs.split(",")[0]) };
        }
        case UdoType.legacy: {
            const none = (t: string) => ["0", "void"].includes(t.trim()) ? "" : t.trim();
            return typedSignature(name, none(udo.outputsText), none(udo.inputsText));
        }
        default:
            return { label: udo.signature, params: [], variadic: false, outputRate: undefined };
    }
}

function fits(sig: Sig, active: number): boolean {
    return sig.variadic || active < sig.params.length || (active === 0 && sig.params.length === 0);
}

// The overload with the rate of the outputs and enough parameters, else the closest one.
function choose(sigs: Sig[], call: Call): number {
    const sameRate = (s: Sig) => call.outputRate === undefined || s.outputRate === call.outputRate;
    // signatures without typed outputs (`abs(var:{i,k,a})`) suit any rate
    const anyRate = (s: Sig) => s.outputRate === undefined;
    const tries = [
        (s: Sig) => sameRate(s) && fits(s, call.active),
        (s: Sig) => anyRate(s) && fits(s, call.active),
        sameRate,
        (s: Sig) => fits(s, call.active)
    ];
    for (const test of tries) {
        const index = sigs.findIndex(test);
        if (index >= 0) { return index; }
    }
    return 0;
}

function activeParam(sig: Sig, active: number): number {
    return sig.variadic && sig.params.length > 0 ? Math.min(active, sig.params.length - 1) : active;
}

export function help(call: Call, sigs: Sig[], documentation: string | undefined): SignatureHelp | undefined {
    sigs = sigs.slice(0, MAX_SIGNATURES);
    if (sigs.length === 0) { return undefined; }
    const chosen = choose(sigs, call);

    // the labels are JavaScript strings: offsets are already UTF-16
    const signatures: SignatureInformation[] = sigs.map(sig => ({
        label: sig.label,
        documentation,
        parameters: sig.params.map(([s, e]) => ({ label: [s, e] as [number, number] })),
        activeParameter: activeParam(sig, call.active)
    }));

    return {
        signatures,
        activeSignature: chosen,
        activeParameter: activeParam(sigs[chosen], call.active)
    };
}
