// Checks the signature help of the web server (src/web/signatureHelp.ts), the port of signature_help.rs
// in csound-lsp, and the completion of opcodes as calls, with the real Csound grammar.
// Run with npm run test-web-signature-help.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const ts = require('typescript');
const { Parser, Language } = require('web-tree-sitter');

const root = path.resolve(__dirname, '..');
const loaded = new Map();

// transpiles a module of src/web and its local imports; packages come from node_modules
function load(file) {
    if (loaded.has(file)) { return loaded.get(file); }
    const exports = {};
    loaded.set(file, exports);
    const source = ts.transpileModule(fs.readFileSync(file, 'utf8'), {compilerOptions:{module:ts.ModuleKind.CommonJS,target:ts.ScriptTarget.ES2020}}).outputText;
    const requireLocal = name => name.startsWith('.') ? load(path.resolve(path.dirname(file), name + '.ts')) : require(name);
    new Function('exports', 'require', source)(exports, requireLocal);
    return exports;
}

const sh = load(path.join(root, 'src/web/signatureHelp.ts'));
const { complete } = load(path.join(root, 'src/web/completion.ts'));
const { iterateTree, UdoType } = load(path.join(root, 'src/web/parser.ts'));

const OPCODES = ['oscili', 'abs', 'outs', 'vco2', 'pan2', 'instr'];
const call = before => sh.callAt(before, n => OPCODES.includes(n));
const named = before => {
    const c = call(before);
    return c ? [c.name, c.active] : undefined;
};
const params = sig => sig.params.map(([s, e]) => sig.label.slice(s, e));

// function calls
assert.deepEqual(named('aout = oscili(0.5, abs(k1), '), ['oscili', 2]);
assert.deepEqual(named('aout = oscili('), ['oscili', 0]);
assert.deepEqual(named('aout = oscili(abs('), ['abs', 0]);
assert.deepEqual(named('aout = oscili(abs(k1), unknown(1, '), ['oscili', 1]);
assert.deepEqual(named('aout = oscili((1 + 2) * 3, '), ['oscili', 1]);

// classic form
assert.deepEqual(named('aout oscili 0.5, '), ['oscili', 1]);
assert.deepEqual(named('aout oscili '), ['oscili', 0]);
assert.deepEqual(named('outs a1, '), ['outs', 1]);
assert.deepEqual(named('aL, aR pan2 asig, '), ['pan2', 1]);
assert.deepEqual(named('aout oscili kArr[1, 2], (1, '), ['oscili', 1]);

// no call
for (const before of ['aout oscili', 'kx = 1 + ', 'instr 1', 'aout foo 1, ', '']) {
    assert.equal(named(before), undefined, before);
}

// strings and comments
assert.deepEqual(named('aout = oscili("a,b", '), ['oscili', 1]);
assert.equal(named('aout = oscili("a,'), undefined);
assert.equal(named('aout oscili 1, 2 ; comment, '), undefined);
assert.equal(named('aout oscili 1, 2 // comment'), undefined);
assert.deepEqual(named('aout oscili 1, /* a, b */ '), ['oscili', 1]);
assert.equal(named('aout oscili 1, /* a, b'), undefined);
assert.deepEqual(named('aout = oscili({{a, b}}, '), ['oscili', 1]);

// lines
assert.equal(named('aout oscili 1, 2\nkx = 1, '), undefined);
assert.deepEqual(named('kx = 1 ; note\naout oscili 1, '), ['oscili', 1]);
assert.deepEqual(named('aout oscili 1, \\\n   2, '), ['oscili', 2]);
assert.deepEqual(named('aout oscili 1, \\  \r\n   2, '), ['oscili', 2]);
assert.deepEqual(named('aout = oscili(1,\n   2, '), ['oscili', 2]);
assert.deepEqual(named('aout = oscili(\n   2, '), ['oscili', 1]);
assert.deepEqual(named('aout = oscili(1, ; note\n   2, '), ['oscili', 2]);
assert.deepEqual(named('kx = abs(\naout vco2 1\naout oscili 1, '), ['oscili', 1]);
assert.deepEqual(named('kx = oscili(0.3, 1\naout = abs('), ['abs', 0]);

// output rate
assert.equal(call('kout oscili ').outputRate, 'k');
assert.equal(call('gaout oscili ').outputRate, 'a');
assert.equal(call('sig:a = oscili(').outputRate, 'a');
assert.equal(call('x = oscili:k(').outputRate, 'k');
assert.equal(call('outs oscili(').name, 'oscili');
assert.equal(call('k1 = abs(oscili(').outputRate, undefined);

// window
const text = Array.from({length: 30}, (_, i) => `l${i}`).join('\n');
const window = sh.windowBefore(text, text.length);
assert.ok(window.startsWith('l9\n') && window.endsWith('l29'), window);
assert.equal(sh.windowBefore('abc', 2), 'ab');
assert.equal(sh.windowBefore('\nabc', 4), '\nabc');

// manual pages
let pages = sh.pageSignatures('oscili', '# oscili\n## Syntax\n=== "Modern"\n    \n```csound\n    ares = oscili(xamp, xcps[, ifn, iphs])\n    kres = oscili(kamp, kcps[, ifn, iphs])\n```\n\n=== "Classic"\n    \n```csound\n    ares oscili xamp, xcps[, ifn, iphs]\n```\n\n### Initialization\n');
assert.equal(pages.length, 1);
assert.equal(pages[0][1][0].label, 'ares = oscili(xamp, xcps[, ifn, iphs])');
assert.deepEqual(params(pages[0][1][0]), ['xamp', 'xcps', 'ifn', 'iphs']);
assert.deepEqual(pages[0][1].map(s => s.outputRate), ['a', 'k']);

let sig = sh.pageSignatures('bformdec', '## Syntax\n```csound\nao1, ao2 bformdec isetup, aw [, ar, as \\\n                  [, abk, al]]\n```\n')[0][1][0];
assert.equal(sig.label, 'ao1, ao2 bformdec isetup, aw [, ar, as [, abk, al]]');
assert.deepEqual(params(sig), ['isetup', 'aw', 'ar', 'as', 'abk', 'al']);

sig = sh.parseSyntaxLine('loopseg', 'ksig loopseg kfreq, ktrig, iphase, kvalue0, ktime0 [, kvalue1] [, ktime1][...]');
assert.deepEqual(params(sig), ['kfreq', 'ktrig', 'iphase', 'kvalue0', 'ktime0', 'kvalue1', 'ktime1']);
assert.ok(sig.variadic);
sig = sh.parseSyntaxLine('array', 'kSamples[] = array(aSignal, kArr[])');
assert.deepEqual(params(sig), ['aSignal', 'kArr[]']);
assert.equal(sig.outputRate, 'k');

const plugin = sh.pageSignatures('semembed', '## Syntax\n\n```csound\nchunks:i[][] = semembed:i(handle:i, text:S)   ; i-rate\npool:k[], changed:k = semembed:k(handle:i, text:S)\n```\n\n## Arguments\n')[0][1];
assert.deepEqual(params(plugin[0]), ['handle:i', 'text:S']);
assert.deepEqual(plugin.map(s => s.outputRate), ['i', 'k']);

pages = sh.pageSignatures('ATSadd', '## Syntax\n=== "Modern"\n```csound\nar = atsadd(ktimepnt, kfmod [, igatefn])\n```\n=== "Classic"\n```csound\nar ATSadd ktimepnt, kfmod [, igatefn]\n```\n');
assert.deepEqual(pages.map(([n]) => n), ['ATSadd', 'atsadd']);
assert.equal(pages[0][1][0].label, 'ar ATSadd ktimepnt, kfmod [, igatefn]');
assert.equal(pages[1][1][0].label, 'ar = atsadd(ktimepnt, kfmod [, igatefn])');

let index = sh.signatureIndex([['harmon234', '## Syntax\n```csound\nares = harmon2(asig, koct)\nares = harmon3(asig, koct, kfrq3)\n```\n']]);
assert.equal(index.size, 2);
assert.deepEqual(params(index.get('harmon3')[0]), ['asig', 'koct', 'kfrq3']);
index = sh.signatureIndex([['foo', '## Syntax\n```csound\nares = foo(kamp)\n```\n'], ['foo', '## Syntax\n```csound\nares = foo(kother)\n```\n']]);
assert.deepEqual(params(index.get('foo')[0]), ['kamp']);

assert.deepEqual(params(sh.parseSyntaxLine('oscili', 'oscili({k, x}amp, xcps [, ifn, iphs])')), ['{k, x}amp', 'xcps', 'ifn', 'iphs']);
assert.equal(sh.parseSyntaxLine('oscil', 'ares oscili xamp'), undefined);
assert.equal(sh.parseSyntaxLine('oscil', 'oscilx'), undefined);

// listed types
sig = sh.typedSignature('oscili', 'a', 'kki[]o');
assert.equal(sig.label, 'a = oscili(k, k, i[], [o])');
assert.deepEqual(params(sig), ['k', 'k', 'i[]', '[o]']);
assert.equal(sig.outputRate, 'a');
assert.equal(sh.typedSignature('abs', 'k[]', ':Complex;[]').label, 'k[] = abs(Complex[])');
sig = sh.typedSignature('outs', '', 'y');
assert.equal(sig.label, 'outs(y...)');
assert.ok(sig.variadic);
assert.equal(sh.typedSignature('argv', 'S[]', '(null)').label, 'S[] = argv()');
assert.equal(sh.typedSignatures('x', [['a', 'k'], ['a', 'k']]).length, 1);

// UDOs
const udo = (udoType, inputsText, outputsText) => ({signature: '', inputs: [], outputs: [], inputsText, outputsText, udoType, isValid: true});
sig = sh.udoSignature('myosc', udo(UdoType.modern, '(kamp:k, kfreq:k, iArr:i[])', '(a)'));
assert.equal(sig.label, 'myosc(kamp:k, kfreq:k, iArr:i[]):a');
assert.deepEqual(params(sig), ['kamp:k', 'kfreq:k', 'iArr:i[]']);
assert.equal(sig.outputRate, 'a');
assert.equal(sh.udoSignature('old', udo(UdoType.legacy, 'kk', 'a')).label, 'a = old(k, k)');
assert.equal(sh.udoSignature('old', udo(UdoType.legacy, '0', '0')).label, 'old()');

// overloads
const sigs = [sh.typedSignature('oscili', 'a', 'kk'), sh.typedSignature('oscili', 'k', 'kkj'), sh.typedSignature('outs', '', 'ky')];
let h = sh.help({name: 'oscili', active: 1, outputRate: 'k'}, sigs, 'doc');
assert.equal(h.activeSignature, 1);
assert.equal(h.activeParameter, 1);
assert.equal(sh.help({name: 'oscili', active: 2, outputRate: undefined}, sigs.slice(0, 2)).activeSignature, 1);
h = sh.help({name: 'outs', active: 5, outputRate: undefined}, sigs.slice(2));
assert.equal(h.activeParameter, 1);
assert.deepEqual(h.signatures[0].parameters[1].label, [8, 12]);
assert.equal(sh.help({name: 'outs', active: 0}, []), undefined);
const generic = ['abs(var:{i,k,a})', 'Array:k = abs(CplxArray)', 'sig:a = abs(CplxArray)'].map(l => sh.parseSyntaxLine('abs', l));
assert.equal(sh.help({name: 'abs', active: 0, outputRate: 'a'}, generic).activeSignature, 2);
assert.equal(sh.help({name: 'abs', active: 0, outputRate: 'i'}, generic).activeSignature, 0);

// completion of opcodes as calls, on documents parsed by the real grammar
(async () => {
    await Parser.init();
    const parser = new Parser();
    const wasm = [path.resolve(root, '../csound-tree-sitter/tree-sitter-csound.wasm'), path.join(root, 'node_modules/tree-sitter-csound/tree-sitter-csound.wasm')].find(fs.existsSync);
    parser.setLanguage(await Language.load(wasm));

    const opcodes = new Map([
        ['oscili', {prefix: 'oscili(xamp, xcps [, ifn, iphs])', body: 'oscili', description: ''}],
        ['outs', {prefix: 'outs(asig1, asig2)', body: 'outs', description: ''}]
    ]);
    const itemFor = (marked, label = 'oscili') => {
        const offset = marked.indexOf('|');
        const text = marked.replace('|', '');
        const before = text.slice(0, offset);
        const position = {line: before.split('\n').length - 1, character: before.length - before.lastIndexOf('\n') - 1};
        const tree = parser.parse(text);
        const report = iterateTree(tree, new Map());
        const doc = {
            tree, text, textLines: text.split('\n'), version: 1, userDefinitions: report.userDefinitions,
            cachedTypedVars: report.typedVars, cachedIncludedUdoFiles: new Map(), includedUdoFiles: new Map(), unresolvedUdoFiles: new Set()
        };
        const items = complete({uri: 'file:///tmp/a.orc', doc, opcodes, flags: new Map(), macros: new Map()}, position, 1);
        return items.find(i => i.label === label);
    };
    const inserted = line => itemFor(`instr 1\n${line}\nendin\n`).insertText;

    for (const line of ['  aout = osc|', '  aout:a = osc|', '  out(osc|', '  aout = 0.5 * osc|', '  if osc|', '  kx = abs(1, osc|', '  aout oscili 0.5, osc|', '  kArr[osc|']) {
        assert.equal(inserted(line), 'oscili($0)', line);
    }
    const item = itemFor('instr 1\n  aout = osc|\nendin\n');
    assert.equal(item.insertTextFormat, 2);
    assert.equal(item.command.command, 'editor.action.triggerParameterHints');

    for (const line of ['  osc|', '  aout osc|', '  aL, osc|', '  aout = osc|(0.5, 440)', '  aout = osc|ili(0.5)']) {
        assert.equal(inserted(line), 'oscili', line);
    }
    assert.equal(itemFor('instr 1\n  aout osc|\nendin\n').command, undefined);

    const udoItem = itemFor('opcode MyOsc(kamp:k):a\n  xout oscili(kamp, 440)\nendop\ninstr 1\n  aout = MyO|\nendin\n', 'MyOsc');
    assert.equal(udoItem.insertText, 'MyOsc($0)');

    // the UDO texts the parser keeps for the signature help
    const report = iterateTree(parser.parse('opcode MyOsc(kamp:k, kfreq:k):a\nendop\nopcode Old, a, kk\nendop\n'), new Map());
    assert.equal(sh.udoSignature('MyOsc', report.userDefinitions.userDefinedOpcodes.get('MyOsc')).label, 'MyOsc(kamp:k, kfreq:k):a');
    assert.equal(sh.udoSignature('Old', report.userDefinitions.userDefinedOpcodes.get('Old')).label, 'a = Old(k, k)');

    console.log('web signature help: ok');
})().catch(error => {
    console.error(error);
    process.exit(1);
});
