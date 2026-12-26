// Checks include guards and included files in the web server (src/web/includes.ts, src/web/parser.ts),
// the port of resolve_udos.rs in csound-lsp, with the real Csound grammar. Run with npm run test-web-includes.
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

const { includeDirs, includeCandidates, refreshIncludedFiles } = load(path.join(root, 'src/web/includes.ts'));
const { iterateTree, parseUdoFile, prepareUdoFile } = load(path.join(root, 'src/web/parser.ts'));

// the grammar webpack bundles: the local checkout when there is one
const localGrammar = path.resolve(root, '../csound-tree-sitter/tree-sitter-csound.wasm');
const grammar = fs.existsSync(localGrammar) ? localGrammar : require.resolve('tree-sitter-csound/tree-sitter-csound.wasm', {paths: [root]});

const HALF = 'opcode Half(x:i):i\n  xout(x * 0.5)\nendop\n';

// INCDIR
assert.deepEqual(includeDirs('-odac --env:INCDIR=/a;/b:c --env:SSDIR=/s ; --env:INCDIR=/comment\n"--env:INCDIR+=../my lib" -d'), ['/a', '/b', 'c', '../my lib']);
assert.deepEqual(includeDirs('--env:INCDIR+=a\n--env:INCDIR=b'), ['b']);
assert.deepEqual(includeDirs('-odac'), []);

// lookup order: including file, document, INCDIR
assert.deepEqual(
    includeCandidates('./x.udo', '/p/sub/a.udo', '/p/main.csd', ['../lib', '/abs']),
    ['/p/sub/x.udo', '/p/x.udo', '/lib/x.udo', '/abs/x.udo']
);
assert.deepEqual(includeCandidates('/abs/x.udo', '/p/main.csd', '/p/main.csd', ['../lib']), ['/abs/x.udo']);

(async () => {
    await Parser.init();
    const parser = new Parser();
    parser.setLanguage(await Language.load(grammar));
    const report = text => {
        const tree = parser.parse(text);
        return { ...iterateTree(tree, new Map()), hasError: tree.rootNode.hasError };
    };
    const names = vars => vars.map(v => v.varName);

    // include guards
    const guard = report(`#ifndef MY_GUARD\n#define MY_GUARD ##\n\n${HALF}\n#endif\n\ninstr 1\n  print Half(1)\n  #ifdef NEVER_DEFINED\n    prints "a"\n  #end\nendin\n`);
    assert.equal(guard.hasError, false);
    assert.deepEqual(names(guard.userDefinitions.userUndefinedVars), []);
    assert.ok(!names(guard.userDefinitions.userUnusedVars).includes('MY_GUARD'));
    assert.ok(guard.udo.has('Half'));

    // #include lines and INCDIR of a document
    const csd = report('<CsoundSynthesizer>\n<CsOptions>\n-n --env:INCDIR=/none;../lib\n</CsOptions>\n<CsInstruments>\n#include "a.udo"\n#include "defs.inc"\n#include "noext"\ninstr 1\nendin\n</CsInstruments>\n</CsoundSynthesizer>\n');
    assert.deepEqual(csd.includes, {files: ['a.udo', 'defs.inc', 'noext'], dirs: ['/none', '../lib']});

    // a document over files in memory
    const files = new Map();
    const reads = [];
    const cache = {cachedIncludedUdoFiles: new Map(), resolvedIncludes: new Map()};
    let current = {files: [], dirs: []};
    const refresh = onlyNew => refreshIncludedFiles(cache, '/p/main.csd', () => current, onlyNew,
        async (file, from, dirs) => {
            reads.push(file);
            const uri = includeCandidates(file, from, '/p/main.csd', dirs).find(p => files.has(p));
            return uri && {uri, content: files.get(uri), contentHash: files.get(uri), pathBaseName: path.basename(uri)};
        },
        result => {
            const file = prepareUdoFile(result.uri);
            file.content = result.content;
            file.contentHash = result.contentHash;
            parseUdoFile(file, parser, new Map());
            return file;
        });
    const cached = () => [...cache.cachedIncludedUdoFiles.keys()].sort();
    const known = (list, name) => [...cache.cachedIncludedUdoFiles.values()].some(f => f[list].has(name));

    // nested, including each other
    files.set('/p/sub/outer.orc', '#include "near.inc"\n#include "main.udo"\ngiSine ftgen 0, 0, 1024, 10, 1\n');
    files.set('/p/sub/near.inc', '#include "outer.orc"\ngkAmp init 0.5\namount@global:k init 1\ninstr 9\n  iLocal = 1\n  print giMissing, iLocal\nendin\n');
    files.set('/p/main.udo', HALF);
    current = {files: ['sub/outer.orc'], dirs: []};
    assert.equal(await refresh(true), true);
    assert.deepEqual(cached(), ['/p/main.udo', '/p/sub/near.inc', '/p/sub/outer.orc']);
    assert.ok(known('udoList', 'Half'));
    for (const name of ['giSine', 'gkAmp', 'amount']) { assert.ok(known('globalList', name), name); }
    for (const name of ['iLocal', 'giMissing']) { assert.ok(!known('globalList', name), name); }

    // nothing is read again while typing; on save only a changed file counts
    reads.length = 0;
    assert.equal(await refresh(true), false);
    assert.deepEqual(reads, []);
    assert.equal(await refresh(false), false);
    files.set('/p/sub/outer.orc', 'giOther = 1\n');
    assert.equal(await refresh(false), true);
    assert.deepEqual(cached(), ['/p/sub/outer.orc']);

    // INCDIR, and a file created later
    files.set('/lib/half.udo', HALF);
    current = {files: ['half.udo'], dirs: []};
    assert.equal(await refresh(true), true, 'outer.orc is dropped');
    assert.deepEqual(cached(), []);
    current = {files: ['half.udo'], dirs: ['../lib']};
    assert.equal(await refresh(true), true);
    assert.deepEqual(cached(), ['/lib/half.udo']);
    files.set('/p/half.udo', HALF);
    await refresh(false);
    assert.deepEqual(cached(), ['/p/half.udo']);

    // the #include line is removed while the file is read
    current = {files: ['half.udo', 'main.udo'], dirs: []};
    const pending = refresh(true);
    current = {files: ['half.udo'], dirs: []};
    await pending;
    assert.deepEqual(cached(), ['/p/half.udo']);

    console.log('web includes: ok');
})().catch(error => { console.error(error); process.exit(1); });
