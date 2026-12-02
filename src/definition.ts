import * as fs from 'async-file'
import * as fsp from 'fs/promises'
import * as path from 'path'
import * as vscode from 'vscode'
import { withLanguageClient } from './extension'
import { FriCASExecutablesFeature } from './fricasexepath'
import { g_connection } from './interactive/repl'

interface DefinitionEntry {
    origin: string
    file: string
    spadroot?: string
}

function escapeRegExp(s: string): string {
    return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

function isSpadOperationDefAt(lines: string[], startIndex: number, endLine: number, opEsc: string): boolean {
    const line = lines[startIndex]
    if (new RegExp(`^\\s*${opEsc}\\s*(?:==|==>)`).test(line)) {
        return true
    }
    if (new RegExp(`^\\s*${opEsc}\\s+[A-Za-z0-9_?!%]+(?:\\s*:\\s*[^=]+)?\\s*==`).test(line)) {
        return true
    }
    if (!new RegExp(`^\\s*${opEsc}\\s*\\(`).test(line)) {
        return false
    }

    let depth = 0
    let inString = false
    const limit = Math.min(endLine, startIndex + 10)
    for (let j = startIndex; j < limit; j++) {
        const cur = lines[j]
        for (let k = 0; k < cur.length; k++) {
            const ch = cur[k]
            if (ch === '"') {
                inString = !inString
            } else if (!inString) {
                if (ch === '(') {
                    depth++
                } else if (ch === ')') {
                    depth--
                    if (depth <= 0) {
                        const rest = cur.slice(k + 1)
                        if (/==/.test(rest)) {
                            return true
                        }
                        if (j + 1 < endLine && /^\s*==/.test(lines[j + 1])) {
                            return true
                        }
                        return false
                    }
                }
            }
        }
    }
    return false
}

export function findOperationLineInSpad(text: string, origin: string, op: string, strict = false): number {
    const cleanOrigin = origin.replace(/&$/, '')
    const lines = text.split('\n')
    const abbrevRe = new RegExp(`^\\s*\\)abbrev\\s+\\S+\\s+\\S+\\s+${escapeRegExp(cleanOrigin)}\\b`)
    const anyAbbrevRe = /^\s*\)abbrev\s+/
    const opEsc = escapeRegExp(op)
    const opSigRe = new RegExp(`^\\s*${opEsc}\\s*:`)

    let originLine = -1
    let endLine = lines.length
    for (let i = 0; i < lines.length; i++) {
        if (originLine === -1) {
            if (abbrevRe.test(lines[i])) {
                originLine = i
            }
        } else if (anyAbbrevRe.test(lines[i])) {
            endLine = i
            break
        }
    }

    if (originLine === -1) {
        return strict ? -1 : 0
    }

    let sigLine = -1
    for (let i = originLine + 1; i < endLine; i++) {
        if (isSpadOperationDefAt(lines, i, endLine, opEsc)) {
            return i
        }
        if (sigLine === -1 && opSigRe.test(lines[i])) {
            sigLine = i
        }
    }

    if (sigLine !== -1) {
        return sigLine
    }
    return strict ? -1 : originLine
}

export async function collectAlgebraDirs(
    fricasExecutablesFeature?: FriCASExecutablesFeature,
    document?: vscode.TextDocument,
    spadroot?: string
): Promise<string[]> {
    const dirs: string[] = []
    const seen = new Set<string>()
    const addDir = (d: string | undefined) => {
        if (d && !seen.has(d)) {
            seen.add(d)
            dirs.push(d)
        }
    }

    if (spadroot) {
        addDir(path.join(spadroot, 'src', 'algebra'))
    }
    const exe = fricasExecutablesFeature
        ? await fricasExecutablesFeature.getActiveFriCASExecutableAsync()
        : undefined
    if (exe) {
        const baseRoot = await exe.getBaseRootFolderPathAsync()
        addDir(path.join(baseRoot, 'src', 'algebra'))
    }
    if (vscode.workspace.workspaceFolders) {
        for (const folder of vscode.workspace.workspaceFolders) {
            addDir(path.join(folder.uri.fsPath, 'src', 'algebra'))
        }
    }
    if (document && document.uri.scheme === 'file' && document.fileName.toLowerCase().endsWith('.spad')) {
        addDir(path.dirname(document.fileName))
    }

    return dirs
}

export async function findConstructorLocation(
    constructorName: string,
    algebraDirs: string[]
): Promise<{ file: string, line: number } | undefined> {
    const abbrevRe = new RegExp(`^\\s*\\)abbrev\\s+\\S+\\s+\\S+\\s+${escapeRegExp(constructorName)}(?:\\s|\\(|$)`)
    for (const dir of algebraDirs) {
        if (!(await fs.exists(dir))) { continue }
        try {
            const entries = await fsp.readdir(dir)
            for (const name of entries) {
                if (!name.toLowerCase().endsWith('.spad')) { continue }
                const fullPath = path.join(dir, name)
                try {
                    const content = await fs.readTextFile(fullPath)
                    if (!content.includes(constructorName)) { continue }
                    const lines = content.split(/\r?\n/)
                    for (let i = 0; i < lines.length; i++) {
                        if (abbrevRe.test(lines[i])) {
                            return { file: fullPath, line: i }
                        }
                    }
                } catch {
                    // Ignore unreadable .spad files
                }
            }
        } catch {
            // Ignore unreadable directory
        }
    }
    return undefined
}

export class FriCASDefinitionProvider implements vscode.DefinitionProvider {
    private constructorFileCache = new Map<string, string>()
    private indexedDirs = new Set<string>()

    constructor(private fricasExecutablesFeature: FriCASExecutablesFeature) {}

    private async indexAlgebraDir(algebraDir: string): Promise<void> {
        if (this.indexedDirs.has(algebraDir) || !(await fs.exists(algebraDir))) {
            return
        }
        this.indexedDirs.add(algebraDir)

        try {
            const entries = await fsp.readdir(algebraDir)
            const abbrevGlobalRe = /^\s*\)abbrev\s+\S+\s+\S+\s+([^\s(]+)/gm
            await Promise.all(entries.map(async (name) => {
                if (!name.toLowerCase().endsWith('.spad')) { return }
                const fullPath = path.join(algebraDir, name)
                try {
                    const content = await fs.readTextFile(fullPath)
                    let m: RegExpExecArray | null
                    abbrevGlobalRe.lastIndex = 0
                    while ((m = abbrevGlobalRe.exec(content)) !== null) {
                        if (m[1] && !this.constructorFileCache.has(m[1])) {
                            this.constructorFileCache.set(m[1], fullPath)
                        }
                    }
                } catch {
                    // Ignore unreadable .spad files
                }
            }))
        } catch {
            // Ignore unreadable directory
        }
    }

    private async getAlgebraDirs(document?: vscode.TextDocument, spadroot?: string): Promise<string[]> {
        const dirs: string[] = []
        const seen = new Set<string>()
        const addDir = (d: string | undefined) => {
            if (d && !seen.has(d)) {
                seen.add(d)
                dirs.push(d)
            }
        }

        if (spadroot) {
            addDir(path.join(spadroot, 'src', 'algebra'))
        }
        const exe = await this.fricasExecutablesFeature.getActiveFriCASExecutableAsync()
        if (exe) {
            const baseRoot = await exe.getBaseRootFolderPathAsync()
            addDir(path.join(baseRoot, 'src', 'algebra'))
        }
        if (vscode.workspace.workspaceFolders) {
            for (const folder of vscode.workspace.workspaceFolders) {
                addDir(path.join(folder.uri.fsPath, 'src', 'algebra'))
            }
        }
        if (document && document.uri.scheme === 'file' && document.fileName.toLowerCase().endsWith('.spad')) {
            addDir(path.dirname(document.fileName))
        }

        return dirs
    }

    private async resolveSpadPath(entry: DefinitionEntry, document?: vscode.TextDocument): Promise<string | undefined> {
        if (entry.file && path.isAbsolute(entry.file) && await fs.exists(entry.file)) {
            return entry.file
        }

        const cleanOrigin = entry.origin.replace(/&$/, '')
        const cached = this.constructorFileCache.get(cleanOrigin)
        if (cached && await fs.exists(cached)) {
            return cached
        }

        const algebraDirs = await this.getAlgebraDirs(document, entry.spadroot)
        for (const dir of algebraDirs) {
            await this.indexAlgebraDir(dir)
        }

        const indexed = this.constructorFileCache.get(cleanOrigin)
        if (indexed && await fs.exists(indexed)) {
            return indexed
        }

        return undefined
    }

    private async scanAlgebraDefinitions(
        document: vscode.TextDocument,
        word: string,
        token: vscode.CancellationToken,
        spadroot?: string
    ): Promise<vscode.Location[]> {
        const opEsc = escapeRegExp(word)
        const quickRe = new RegExp(`^\\s*${opEsc}(?:\\s*\\(|\\s*(?:==|==>)|\\s+[A-Za-z0-9_?!%]+.*==)`, 'm')
        const locations: vscode.Location[] = []
        const seenLoc = new Set<string>()
        const seenBasenames = new Set<string>()

        const scanText = (filePath: string, text: string) => {
            if (!quickRe.test(text)) { return }
            const lines = text.split('\n')
            for (let i = 0; i < lines.length; i++) {
                if (isSpadOperationDefAt(lines, i, lines.length, opEsc)) {
                    const key = `${filePath}:${i}`
                    if (!seenLoc.has(key)) {
                        seenLoc.add(key)
                        locations.push(new vscode.Location(vscode.Uri.file(filePath), new vscode.Position(i, 0)))
                    }
                }
            }
        }

        const algebraDirs = await this.getAlgebraDirs(document, spadroot)
        for (const dir of algebraDirs) {
            if (token.isCancellationRequested) { break }
            if (!(await fs.exists(dir))) { continue }
            try {
                const entries = await fsp.readdir(dir)
                const pendingBasenames: string[] = []
                await Promise.all(entries.map(async (name) => {
                    const lower = name.toLowerCase()
                    if (!lower.endsWith('.spad') || seenBasenames.has(lower)) { return }
                    pendingBasenames.push(lower)
                    const fullPath = path.join(dir, name)
                    try {
                        const content = await fs.readTextFile(fullPath)
                        scanText(fullPath, content)
                    } catch {
                        // Ignore unreadable .spad files
                    }
                }))
                for (const b of pendingBasenames) {
                    seenBasenames.add(b)
                }
            } catch {
                // Ignore unreadable directory
            }
        }

        if (document.uri.scheme === 'file') {
            const docBase = path.basename(document.fileName).toLowerCase()
            if (!seenBasenames.has(docBase)) {
                seenBasenames.add(docBase)
                scanText(document.fileName, document.getText())
            }
        }

        return locations
    }

    async provideDefinition(
        document: vscode.TextDocument,
        position: vscode.Position,
        token: vscode.CancellationToken
    ): Promise<vscode.Location[]> {
        const wordRange = document.getWordRangeAtPosition(position)
        if (!wordRange || token.isCancellationRequested) {
            return []
        }

        const word = document.getText(wordRange).trim()
        if (!word) {
            return []
        }

        try {
            let entries = await withLanguageClient(
                async languageClient => {
                    return await languageClient.sendRequest<DefinitionEntry[]>('repl/getDefinitions', { word })
                },
                () => undefined
            )
            if ((!entries || entries.length === 0) && g_connection) {
                entries = await g_connection.sendRequest<DefinitionEntry[]>(
                    'repl/getDefinitions',
                    { word }
                )
            }

            const spadroot = Array.isArray(entries) && entries.length > 0 ? entries[0].spadroot : undefined
            const fileCache = new Map<string, string>()
            const locations: vscode.Location[] = []
            const originFallbackLocations: vscode.Location[] = []
            const seenLoc = new Set<string>()
            const seenFallback = new Set<string>()

            if (Array.isArray(entries)) {
                for (const entry of entries) {
                    if (token.isCancellationRequested) { break }
                    const resolved = await this.resolveSpadPath(entry, document)
                    if (!resolved) { continue }

                    let text = fileCache.get(resolved)
                    if (text === undefined) {
                        text = await fs.readTextFile(resolved)
                        fileCache.set(resolved, text)
                    }

                    const line = findOperationLineInSpad(text, entry.origin, word, true)
                    if (line !== -1) {
                        const key = `${resolved}:${line}`
                        if (!seenLoc.has(key)) {
                            seenLoc.add(key)
                            locations.push(new vscode.Location(vscode.Uri.file(resolved), new vscode.Position(line, 0)))
                        }
                    } else {
                        const fallbackLine = findOperationLineInSpad(text, entry.origin, word, false)
                        const key = `${resolved}:${fallbackLine}`
                        if (!seenFallback.has(key)) {
                            seenFallback.add(key)
                            originFallbackLocations.push(new vscode.Location(vscode.Uri.file(resolved), new vscode.Position(fallbackLine, 0)))
                        }
                    }
                }
            }

            if (!token.isCancellationRequested) {
                const scanned = await this.scanAlgebraDefinitions(document, word, token, spadroot)
                for (const loc of scanned) {
                    const key = `${loc.uri.fsPath}:${loc.range.start.line}`
                    if (!seenLoc.has(key)) {
                        seenLoc.add(key)
                        locations.push(loc)
                    }
                }
            }

            if (locations.length > 0) {
                return locations
            }
            return originFallbackLocations
        } catch {
            return []
        }
    }
}
