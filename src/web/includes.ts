import type { UdoFile } from './parser';
import type { ResolveIncludedUdoResult } from './utils';

// Port of the include lookup of csound-lsp (src/resolve_udos.rs). The browser Csound has no
// environment and no .csound7rc, so INCDIR comes only from <CsOptions>.

const INCDIR_FLAG = "--env:INCDIR";

// The folders of INCDIR set by the text of a <CsOptions> block: `=` replaces them, `+=` adds to them.
// Read from the text: a list is separated by `;`, which the grammar takes for a comment.
export function includeDirs(options: string): string[] {
    let dirs: string[] = [];
    for (const line of options.split(/\r?\n/)) {
        for (const quotedArg of line.match(/(?:"[^"]*"|[^\s"])+/g) ?? []) {
            const arg = quotedArg.replace(/"/g, "");
            if (arg.startsWith(";") || arg.startsWith("#")) { break; }
            const assignment = arg.startsWith(INCDIR_FLAG) ? arg.slice(INCDIR_FLAG.length).match(/^(\+?=)(.*)$/) : null;
            if (!assignment) { continue; }
            const values = assignment[2].split(/[;:]/).map(dir => dir.trim()).filter(dir => dir);
            dirs = assignment[1] === "=" ? values : [...dirs, ...values];
        }
    }
    return dirs;
}

function joinPath(dir: string, path: string): string {
    const parts: string[] = [];
    for (const part of (path.startsWith("/") ? path : `${dir}/${path}`).split("/")) {
        if (part === "..") {
            parts.pop();
        } else if (part && part !== ".") {
            parts.push(part);
        }
    }
    return `/${parts.join("/")}`;
}

// Where Csound looks for an included file: next to the file that includes it, next to the
// document, then in the INCDIR folders, which are relative to the folder of the document.
export function includeCandidates(file: string, includingPath: string, documentPath: string, dirs: string[]): string[] {
    const folder = (path: string) => path.slice(0, path.lastIndexOf("/"));
    const documentDir = folder(documentPath);
    const candidates = [folder(includingPath), documentDir, ...dirs.map(dir => joinPath(documentDir, dir))]
        .map(dir => joinPath(dir, file));
    return Array.from(new Set(candidates));
}

// What a document includes, directly or through another file.
export interface Includes {
    // paths of the #include lines of the document, as written
    files: string[],
    dirs: string[]
}

export interface IncludeCache {
    // files read, by URI
    cachedIncludedUdoFiles: Map<string, UdoFile>,
    // URI of each #include already looked for, undefined when it was not found
    resolvedIncludes: Map<string, string | undefined>
}

type ReadInclude = (file: string, includingUri: string, dirs: string[]) => Promise<ResolveIncludedUdoResult | undefined>;

function includeKey(file: string, includingUri: string, dirs: string[]): string {
    return JSON.stringify([file, includingUri, dirs]);
}

// Drops the files that the document no longer reaches. Returns true when there was one.
function dropUnreachable(cache: IncludeCache, documentUri: string, includes: Includes): boolean {
    const keys = new Set<string>();
    const uris = new Set<string>();
    const toVisit = includes.files.map(file => ({ file, from: documentUri }));
    while (toVisit.length > 0) {
        const { file, from } = toVisit.pop()!;
        const key = includeKey(file, from, includes.dirs);
        keys.add(key);
        const uri = cache.resolvedIncludes.get(key);
        if (!uri || uris.has(uri)) { continue; }
        uris.add(uri);
        toVisit.push(...(cache.cachedIncludedUdoFiles.get(uri)?.includes ?? []).map(f => ({ file: f, from: uri })));
    }

    for (const key of Array.from(cache.resolvedIncludes.keys())) {
        if (!keys.has(key)) { cache.resolvedIncludes.delete(key); }
    }
    let dropped = false;
    for (const uri of Array.from(cache.cachedIncludedUdoFiles.keys())) {
        if (!uris.has(uri)) {
            cache.cachedIncludedUdoFiles.delete(uri);
            dropped = true;
        }
    }
    return dropped;
}

// Reads the included files and the files they include in turn. With `onlyNew`, only the includes
// never looked for are requested. `current` gives the includes of the latest version of the
// document, which may change while files are read. Returns true when the known definitions changed.
export async function refreshIncludedFiles(
    cache: IncludeCache,
    documentUri: string,
    current: () => Includes,
    onlyNew: boolean,
    read: ReadInclude,
    parse: (result: ResolveIncludedUdoResult) => UdoFile
): Promise<boolean> {
    const { files, dirs } = current();
    const seen = new Set<string>();
    const toVisit = files.map(file => ({ file, from: documentUri }));
    let changed = false;

    while (toVisit.length > 0) {
        const { file, from } = toVisit.pop()!;
        const key = includeKey(file, from, dirs);
        if (!onlyNew || !cache.resolvedIncludes.has(key)) {
            const result = await read(file, from, dirs);
            cache.resolvedIncludes.set(key, result?.uri);
            if (result && cache.cachedIncludedUdoFiles.get(result.uri)?.contentHash !== result.contentHash) {
                cache.cachedIncludedUdoFiles.set(result.uri, parse(result));
                changed = true;
            }
        }

        const uri = cache.resolvedIncludes.get(key);
        // also stops files that include each other
        if (!uri || seen.has(uri)) { continue; }
        seen.add(uri);
        toVisit.push(...(cache.cachedIncludedUdoFiles.get(uri)?.includes ?? []).map(f => ({ file: f, from: uri })));
    }

    return dropUnreachable(cache, documentUri, current()) || changed;
}
