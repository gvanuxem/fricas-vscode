import * as markdownit from 'markdown-it'
import * as path from 'path'
import * as vscode from 'vscode'
import { withLanguageClient } from '../extension'
import { constructCommandString, getVersionedParamsAtPosition, registerCommand } from '../utils'
import { g_connection, executeInREPL, requestTypeCallTool } from '../interactive/repl'
import { collectAlgebraDirs, findConstructorLocation } from '../definition'
import { FriCASExecutablesFeature } from '../fricasexepath'

function openArgs(href: string) {
    const matches = href.match(/^((\w+\:\/\/)?.+?)(?:[\:#](\d+))?$/)
    if (!matches) {
        return { uri: vscode.Uri.parse(href), line: undefined }
    }
    const uri = vscode.Uri.parse(matches[1])
    const line = matches[3] ? parseInt(matches[3]) : undefined
    return { uri, line }
}

const md = new markdownit().use(
    require('@traptitech/markdown-it-katex'),
    {
        output: 'html'
    }
).use(
    require('markdown-it-footnote')
)

// add custom validator to allow for file:// links
const BAD_PROTO_RE = /^(vbscript|javascript|data):/
const GOOD_DATA_RE = /^data:image\/(gif|png|jpeg|webp);/
md.validateLink = (url) => {
    // url should be normalized at this point, and existing entities are decoded
    const str = url.trim().toLowerCase()

    return BAD_PROTO_RE.test(str) ? (GOOD_DATA_RE.test(str) ? true : false) : true
}

md.renderer.rules.link_open = (tokens, idx, options, env, self) => {
    const aIndex = tokens[idx].attrIndex('href')
    const attrs = tokens[idx].attrs

    if (aIndex >= 0 && attrs && attrs[aIndex][1] === '@ref' && tokens.length > idx + 1) {
        const commandUri = constructCommandString('language-fricas.search-word', { searchTerm: tokens[idx + 1].content })
        attrs[aIndex][1] = vscode.Uri.parse(commandUri).toString()
    } else if (aIndex >= 0 && attrs) {
        const href = attrs[aIndex][1]
        if (!href.startsWith('command:') && !href.startsWith('http://') && !href.startsWith('https://') && !href.startsWith('#')) {
            const { uri, line } = openArgs(href)
            let commandUri
            if (line === undefined) {
                commandUri = constructCommandString('vscode.open', uri)
            } else {
                commandUri = constructCommandString('language-fricas.openFile', { path: uri.toString(), line })
            }
            attrs[aIndex][1] = commandUri
        }
    }

    return self.renderToken(tokens, idx, options)
}

export function activate(context: vscode.ExtensionContext, fricasExecutablesFeature?: FriCASExecutablesFeature) {
    const provider = new DocumentationViewProvider(context, fricasExecutablesFeature)

    context.subscriptions.push(
        registerCommand('language-fricas.show-documentation-pane', () => provider.showDocumentationPane()),
        registerCommand('language-fricas.open-constructor', async (params: { constructor?: string }) => {
            const name = params?.constructor?.trim()
            if (!name) { return }
            const dirs = await collectAlgebraDirs(fricasExecutablesFeature, vscode.window.activeTextEditor?.document)
            const loc = await findConstructorLocation(name, dirs)
            if (loc) {
                const doc = await vscode.workspace.openTextDocument(vscode.Uri.file(loc.file))
                const pos = new vscode.Position(loc.line, 0)
                await vscode.window.showTextDocument(doc, {
                    selection: new vscode.Range(pos, pos)
                })
            } else {
                provider.findHelp({ searchTerm: name })
            }
        }),
        registerCommand('language-fricas.search-documentation', async () => {
            const editor = vscode.window.activeTextEditor
            let defaultQuery = ''
            if (editor && !editor.selection.isEmpty) {
                defaultQuery = editor.document.getText(editor.selection)
            } else if (editor) {
                const wordRange = editor.document.getWordRangeAtPosition(editor.selection.start)
                if (wordRange) {
                    defaultQuery = editor.document.getText(wordRange)
                }
            }
            const query = await vscode.window.showInputBox({
                prompt: 'Search FriCAS documentation by keyword, wildcard, or logical pattern:',
                placeHolder: 'e.g. determinant, groebner, *matrix* and *eigenvalue*',
                value: defaultQuery
            })
            if (query && query.trim()) {
                await provider.showDocumentationFromWord(query.trim())
            }
        }),
        registerCommand('language-fricas.show-documentation', () => provider.showDocumentation()),
        registerCommand('language-fricas.browse-back-documentation', () => provider.browseBack()),
        registerCommand('language-fricas.browse-forward-documentation', () => provider.browseForward()),
        registerCommand('language-fricas.search-word', (params) => provider.findHelp(params)),
        vscode.window.registerWebviewViewProvider('fricas-documentation', provider),
        vscode.languages.registerHoverProvider({ scheme: 'file', language: 'fricas' }, provider)
    )
}

export class DocumentationViewProvider implements vscode.WebviewViewProvider, vscode.HoverProvider {
    private view?: vscode.WebviewView
    private context: vscode.ExtensionContext
    private fricasExecutablesFeature?: FriCASExecutablesFeature

    private backStack = Array<string>() // also keep current page
    private forwardStack = Array<string>()

    private viewReadyResolve?: () => void
    private viewReadyPromise: Promise<void>

    constructor(context: vscode.ExtensionContext, fricasExecutablesFeature?: FriCASExecutablesFeature) {
        this.context = context
        this.fricasExecutablesFeature = fricasExecutablesFeature
        this.viewReadyPromise = new Promise(resolve => {
            this.viewReadyResolve = resolve
        })
    }

    private async findConstructorSource(word: string): Promise<{ file: string, line: number } | undefined> {
        if (!/^[A-Z][A-Za-z0-9]*$/.test(word)) {
            return undefined
        }
        const dirs = await collectAlgebraDirs(this.fricasExecutablesFeature, vscode.window.activeTextEditor?.document)
        return findConstructorLocation(word, dirs)
    }

    resolveWebviewView(view: vscode.WebviewView, context: vscode.WebviewViewResolveContext) {
        this.view = view

        view.webview.options = {
            enableScripts: true,
            enableCommandUris: true
        }
        this.setHTML(this.createWebviewHTML(this.getLandingPageMD()))

        view.webview.onDidReceiveMessage(msg => {
            if (msg.type === 'search') {
                this.showDocumentationFromWord(msg.query)
            } else if (msg.type === 'home') {
                this.showLandingPage()
            } else {
                console.error('unknown message received')
            }
        })

        this.viewReadyResolve?.()
    }

    async provideHover(document: vscode.TextDocument, position: vscode.Position, token: vscode.CancellationToken): Promise<vscode.Hover | null> {
        const wordRange = document.getWordRangeAtPosition(position)
        if (!wordRange) { return null }
        const word = document.getText(wordRange)

        if (this.isSuppressedNumber(word)) { return null }

        // Don't auto-start a REPL from hover — only use existing connections
        const docAsMD = await this.getDocumentationFromWord(word, false)
        if (!docAsMD || token.isCancellationRequested) { return null }

        const mdString = new vscode.MarkdownString(this.formatOperationDocResult(docAsMD))
        const commandUri = vscode.Uri.parse(`command:language-fricas.search-word?${encodeURIComponent(JSON.stringify({ searchTerm: word }))}`)
        const loc = await this.findConstructorSource(word)
        const sourceLink = loc
            ? ` &nbsp;|&nbsp; [Open \`${path.basename(loc.file)}:${loc.line + 1}\`](${constructCommandString('language-fricas.open-constructor', { constructor: word })})`
            : ''
        mdString.appendMarkdown(`\n\n---\n\n[Show in Documentation Pane](${commandUri.toString()})${sourceLink}`)
        mdString.isTrusted = true
        return new vscode.Hover(mdString, wordRange)
    }

    findHelp(params: { searchTerm: string }) {
        this.showDocumentationFromWord(params.searchTerm)
    }

    async showLandingPage() {
        this.forwardStack = []
        const html = this.createWebviewHTML(this.getLandingPageMD())
        this.setHTML(html)
    }

    async showDocumentationPane() {
        if (!this.view) {
            // this forces the webview to be resolved, but changes focus:
            vscode.commands.executeCommand('fricas-documentation.focus')
            await this.viewReadyPromise
        }
        if (this.view) {
            this.view.show(true)
        }
    }

    async showDocumentationFromWord(word: string) {
        if (!word || word.trim().length === 0) {
            this.showLandingPage()
            return
        }
        word = word.trim()
        await this.showDocumentationPane()
        this.setHTML(this.createWebviewHTML('### Searching for documentation...', word), false)

        const docAsMD = await this.getDocumentationFromWord(word)
        const loc = docAsMD ? await this.findConstructorSource(word) : undefined
        const fullDocMD = docAsMD && loc
            ? `${docAsMD}\n\n- **Source**: [\`${word}\` (\`${path.basename(loc.file)}:${loc.line + 1}\`)](${constructCommandString('language-fricas.open-constructor', { constructor: word })})`
            : docAsMD
        this.forwardStack = []
        const html = this.createWebviewHTML(fullDocMD || `No documentation found for \`${word}\`.`, word)
        this.setHTML(html)
    }

    async getDocumentationFromWord(word: string, allowStartREPL: boolean = true): Promise<string> {
        if (this.isSuppressedNumber(word)) {
            return ''
        }
        const fetchPromise = (async () => {
            // Try language client first (LSP)
            const lsResult = await withLanguageClient(
                async languageClient => {
                    return await languageClient.sendRequest<string>('repl/getDocFromWord', { word: word })
                }, err => {
                    return ''
                }
            )
            if (lsResult) { return this.cleanReplDocResult(lsResult) }

            // Try REPL message connection tool: get-documentation / list-constructors
            if (g_connection) {
                const isDocSearchQuery = /\s/.test(word)

                // If it's a single-word pattern, query list-constructors directly
                if (!isDocSearchQuery && (word.includes('*') || word.includes('?'))) {
                    try {
                        const listRes = await g_connection.sendRequest(requestTypeCallTool, {
                            name: 'list-constructors',
                            arguments: { pattern: word }
                        })
                        const listText = this.cleanReplDocResult(listRes?.content?.[0]?.text || '')
                        if (listText && listText.trim().length > 0) {
                            const formatted = this.formatConstructorList(listText)
                            if (formatted && formatted.trim()) {
                                return formatted
                            }
                        }
                    } catch (err) {
                        console.debug('list-constructors tool failed', err)
                    }
                }

                if (!isDocSearchQuery) {
                    try {
                        let result = await g_connection.sendRequest(requestTypeCallTool, {
                            name: 'get-documentation',
                            arguments: { name: word, type: 'operation' }
                        })
                        let replResult = this.cleanReplDocResult(result?.content?.[0]?.text || '')
                        if (replResult && replResult.trim().length > 0) { return replResult }

                        // If not found, try as constructor
                        result = await g_connection.sendRequest(requestTypeCallTool, {
                            name: 'get-documentation',
                            arguments: { name: word, type: 'constructor' }
                        })
                        replResult = this.cleanReplDocResult(result?.content?.[0]?.text || '')
                        if (replResult && replResult.trim().length > 0) { return replResult }
                    } catch (err) {
                        console.debug('get-documentation tool failed, trying direct eval', err)
                    }

                    // If nothing was found, try searching for similar constructors with pattern *word*
                    try {
                        const listRes = await g_connection.sendRequest(requestTypeCallTool, {
                            name: 'list-constructors',
                            arguments: { pattern: `*${word}*` }
                        })
                        const listText = this.cleanReplDocResult(listRes?.content?.[0]?.text || '')
                        if (listText && listText.trim().length > 0) {
                            const formatted = this.formatConstructorList(listText)
                            if (formatted && formatted.trim()) {
                                return `No exact documentation found for \`${word}\`.\n\n### Related Constructors:\n\n${formatted}`
                            }
                        }
                    } catch (err) {
                        // Ignore pattern search failure
                    }
                }

                // Fall back to full-text documentation search via MCP tool
                try {
                    const searchRes = await g_connection.sendRequest(requestTypeCallTool, {
                        name: 'search-documentation',
                        arguments: { query: word, format: 'markdown' }
                    })
                    const searchText = this.cleanReplDocResult(searchRes?.content?.[0]?.text || '')
                    if (searchText && searchText.trim().length > 0 && !searchText.startsWith('No documentation found')) {
                        return this.formatSearchDocResult(searchText)
                    }
                } catch (err) {
                    console.debug('search-documentation tool failed', err)
                }
            }

            // Fallback: directly evaluate FriCAS documentation commands via REPL
            // Only attempt if REPL is already running or we're allowed to start one
            if (g_connection || allowStartREPL) {
                try {
                    const isDocSearchQuery = /\s/.test(word)

                    if (!isDocSearchQuery) {
                        const opResult = await executeInREPL(
                            `operationDocumentation("${word}")$SDOC`
                        )
                        const opDoc = this.cleanReplDocResult(opResult?.inline || opResult?.all || '')
                        if (opDoc) { return opDoc }

                        const conResult = await executeInREPL(
                            `constructorDocumentation("${word}")$SDOC`
                        )
                        const conDoc = this.cleanReplDocResult(conResult?.inline || conResult?.all || '')
                        if (conDoc) { return conDoc }

                        // Pattern search fallback
                        if (word.includes('*') || word.includes('?')) {
                            const listResult = await executeInREPL(
                                `listConstructors("${word}")$SDOC`
                            )
                            const listDoc = this.cleanReplDocResult(listResult?.inline || listResult?.all || '')
                            if (listDoc && listDoc !== '[]') {
                                const formatted = this.formatConstructorList(listDoc)
                                if (formatted && formatted.trim()) {
                                    return formatted
                                }
                            }
                        }
                    }
                    // Direct REPL full-text documentation search fallback
                    try {
                        const searchResult = await executeInREPL(
                            `searchDocumentation("${word}")$SDOC`
                        )
                        const searchDoc = this.cleanReplDocResult(searchResult?.inline || searchResult?.all || '')
                        if (searchDoc && !searchDoc.startsWith('No documentation found')) {
                            return this.formatSearchDocResult(searchDoc)
                        }
                    } catch (err) {
                        console.debug('REPL searchDocumentation eval failed', err)
                    }
                } catch (err) {
                    console.error('Direct REPL eval for doc failed', err)
                }
            }
            return ''
        })()

        let timer: ReturnType<typeof setTimeout> | undefined
        const timeoutPromise = new Promise<string>((resolve) => {
            timer = setTimeout(() => resolve(''), 10000)
        })

        return Promise.race([fetchPromise, timeoutPromise]).finally(() => {
            if (timer) { clearTimeout(timer) }
        })
    }

    private cleanReplDocResult(text: string | any): string {
        if (!text) { return '' }
        if (typeof text !== 'string') {
            // Handle case where result might be an object (e.g. Hover result)
            if (text.contents && text.contents.value) {
                text = text.contents.value
            } else if (text.value) {
                text = text.value
            } else {
                text = JSON.stringify(text)
            }
        }
        // Strip surrounding whitespace
        let cleaned = text.trim()
        // Ignore FriCAS evaluation errors during doc lookup
        if (cleaned.startsWith('Evaluation Error:') || cleaned.includes('>> Error') || cleaned.includes('>> System error')) {
            return ''
        }
        // Remove trailing FriCAS types
        cleaned = cleaned.replace(/\s*Type:\s*(?:String|Void)\s*$/, '').trim()
        // Strip surrounding quotes if present
        if (cleaned.startsWith('"') && cleaned.endsWith('"')) {
            cleaned = cleaned.slice(1, -1)
        }
        // Unescape newlines (both actual and literal \n)
        cleaned = cleaned.replace(/\\n/g, '\n').replace(/\\"/g, '"')
        return cleaned
    }

    public formatConstructorList(rawText: string): string {
        if (!rawText || !rawText.trim()) {
            return ''
        }

        const parseList = (categoryKey: string): string[] => {
            const re = new RegExp(`${categoryKey}\\s*=\\s*\\[([\\s\\S]*?)\\](?=\\s*,|\\s*\\]|\\s*Type:)`, 'i')
            const match = rawText.match(re)
            if (!match || !match[1]) {
                return []
            }
            return match[1]
                .replace(/\s+/g, ' ')
                .split(',')
                .map(s => s.trim().replace(/^['"]|['"]$/g, ''))
                .filter(s => s.length > 0)
        }

        const categories = parseList('categories')
        const domains = parseList('domains')
        const packages = parseList('packages')

        if (categories.length === 0 && domains.length === 0 && packages.length === 0) {
            const listMatch = rawText.match(/\[([\\s\\S]*?)\]/)
            if (listMatch && listMatch[1]) {
                const items = listMatch[1]
                    .replace(/\s+/g, ' ')
                    .split(',')
                    .map(s => s.trim().replace(/^['"]|['"]$/g, ''))
                    .filter(s => s.length > 0)
                if (items.length > 0) {
                    return items
                        .map(item => `- [\`${item}\`](${constructCommandString('language-fricas.search-word', { searchTerm: item })})`)
                        .join('\n')
                }
            }
            return rawText
        }

        const sections: string[] = []

        const formatSection = (title: string, items: string[]) => {
            if (items.length === 0) { return }
            const links = items.map(
                name => `[\`${name}\`](${constructCommandString('language-fricas.search-word', { searchTerm: name })})`
            )
            sections.push(`### ${title} (${items.length})\n\n${links.join(' &nbsp;•&nbsp; ')}`)
        }

        formatSection('Categories', categories)
        formatSection('Domains', domains)
        formatSection('Packages', packages)

        return sections.join('\n\n---\n\n')
    }

    public formatSearchDocResult(rawText: string): string {
        if (!rawText || !rawText.trim()) {
            return ''
        }
        return rawText.replace(/\b([A-Z][A-Za-z0-9]+)\b/g, (match) => {
            return `[\`${match}\`](${constructCommandString('language-fricas.search-word', { searchTerm: match })})`
        })
    }

    public formatOperationDocResult(rawText: string): string {
        if (!rawText || !rawText.trim()) {
            return ''
        }
        if (!/^Signature:\s+/m.test(rawText) && !/^From:\s+/m.test(rawText)) {
            return rawText
        }
        const lines = rawText.split(/\r?\n/)
        const out: string[] = []
        let inWhere = false
        let sawMeta = false
        for (const line of lines) {
            const sigMatch = line.match(/^Signature:\s*(.+)$/)
            if (sigMatch) {
                inWhere = false
                sawMeta = true
                if (out.length > 0 && out[out.length - 1] !== '') {
                    out.push('')
                }
                out.push(`- **Signature**: \`${sigMatch[1].trim()}\``)
                continue
            }
            const fromMatch = line.match(/^From:\s*(.+)$/)
            if (fromMatch) {
                inWhere = false
                sawMeta = true
                const origin = fromMatch[1].trim()
                const ctorMatch = origin.match(/^([A-Z][A-Za-z0-9]*)(.*)$/)
                const formattedOrigin = ctorMatch
                    ? `[\`${ctorMatch[1]}\`](${constructCommandString('language-fricas.open-constructor', { constructor: ctorMatch[1] })})${ctorMatch[2] ? `\`${ctorMatch[2]}\`` : ''}`
                    : `\`${origin}\``
                out.push(`- **From**: ${formattedOrigin}`)
                continue
            }
            if (/^Where:\s*$/.test(line)) {
                inWhere = true
                sawMeta = true
                out.push(`- **Where**:`)
                continue
            }
            if (inWhere) {
                const whereEntry = line.match(/^\s+([^:\s]+)\s*:\s*(.+)$/)
                if (whereEntry) {
                    const constraint = whereEntry[2].trim().replace(/\b([A-Z][A-Za-z0-9]+)\b/g, (match) => {
                        if (match === 'Join') { return match }
                        return `[\`${match}\`](${constructCommandString('language-fricas.open-constructor', { constructor: match })})`
                    })
                    out.push(`  - \`${whereEntry[1]}\` : ${constraint}`)
                    continue
                }
                if (line.trim() === '') {
                    inWhere = false
                }
            }
            if (line.trim() === '' && sawMeta) {
                sawMeta = false
                out.push('')
                out.push('---')
                out.push('')
                continue
            }
            out.push(line)
        }
        return out.join('\n').replace(/(?:\n---\n\s*)+$/g, '').trim()
    }

    async showDocumentation() {
        const editor = vscode.window.activeTextEditor
        if (!editor) { return }

        const wordRange = editor.document.getWordRangeAtPosition(editor.selection.start)
        const word = wordRange ? editor.document.getText(wordRange) : ''

        await this.showDocumentationPane()
        this.setHTML(this.createWebviewHTML('### Searching for documentation...', word), false)

        const docAsMD = await this.getDocumentation(editor)
        const loc = docAsMD && word ? await this.findConstructorSource(word) : undefined
        const fullDocMD = docAsMD && loc
            ? `${docAsMD}\n\n- **Source**: [\`${word}\` (\`${path.basename(loc.file)}:${loc.line + 1}\`)](${constructCommandString('language-fricas.open-constructor', { constructor: word })})`
            : docAsMD

        this.forwardStack = [] // initialize forward page stack for manual search
        const html = this.createWebviewHTML(fullDocMD || 'No documentation found at current position.', word)
        this.setHTML(html)
    }

    async getDocumentation(editor: vscode.TextEditor): Promise<string> {
        const wordRange = editor.document.getWordRangeAtPosition(editor.selection.start)
        const word = wordRange ? editor.document.getText(wordRange) : undefined
        const posParams = getVersionedParamsAtPosition(editor.document, editor.selection.start)
        const params = { ...posParams, word: word }

        const fetchPromise = (async () => {
            const lsResult = await withLanguageClient(
                async languageClient => {
                    return await languageClient.sendRequest<string>('repl/getDocAt', params)
                }, err => {
                    return ''
                }
            )
            if (lsResult) { return this.cleanReplDocResult(lsResult) }

            if (g_connection) {
                try {
                    let result = await g_connection.sendRequest(requestTypeCallTool, {
                        name: 'get-documentation',
                        arguments: { name: word, type: 'operation' }
                    })
                    let replResult = result.content[0].text
                    if (replResult && replResult.trim().length > 0) { return replResult }

                    // If not found, try as constructor
                    result = await g_connection.sendRequest(requestTypeCallTool, {
                        name: 'get-documentation',
                        arguments: { name: word, type: 'constructor' }
                    })
                    replResult = result.content[0].text
                    if (replResult && replResult.trim().length > 0) { return replResult }
                } catch (err) {
                    console.error('REPL message Tool call failed, trying direct eval', err)
                }
            }

            // Fallback: extract word at cursor and evaluate FriCAS doc commands
            try {
                const wordRange = editor.document.getWordRangeAtPosition(editor.selection.start)
                if (wordRange) {
                    const word = editor.document.getText(wordRange)
                    return await this.getDocumentationFromWord(word)
                }
            } catch (err) {
                console.error('Direct REPL eval for doc failed', err)
            }
            return ''
        })()

        let timer: ReturnType<typeof setTimeout> | undefined
        const timeoutPromise = new Promise<string>((resolve) => {
            timer = setTimeout(() => resolve(''), 10000)
        })

        return Promise.race([fetchPromise, timeoutPromise]).finally(() => {
            if (timer) { clearTimeout(timer) }
        })
    }

    createWebviewHTML(docAsMD: string, query: string = '') {
        const docAsHTML = md.render(this.formatOperationDocResult(docAsMD))
        if (!this.view) {
            return docAsHTML
        }

        const extensionPath = this.context.extensionPath
        const webview = this.view.webview

        const googleFontscss = webview.asWebviewUri(vscode.Uri.file(path.join(extensionPath, 'libs', 'google_fonts', 'css')))
        const fontawesomecss = webview.asWebviewUri(vscode.Uri.file(path.join(extensionPath, 'libs', 'fontawesome', 'fontawesome.min.css')))
        const solidcss = webview.asWebviewUri(vscode.Uri.file(path.join(extensionPath, 'libs', 'fontawesome', 'solid.min.css')))
        const brandscss = webview.asWebviewUri(vscode.Uri.file(path.join(extensionPath, 'libs', 'fontawesome', 'brands.min.css')))
        const documenterStylesheetcss = webview.asWebviewUri(vscode.Uri.file(path.join(extensionPath, 'libs', 'documenter', 'documenter-vscode.css')))
        const katexcss = webview.asWebviewUri(vscode.Uri.file(path.join(extensionPath, 'libs', 'katex', 'katex.min.css')))

        const webfontjs = webview.asWebviewUri(vscode.Uri.file(path.join(extensionPath, 'libs', 'webfont', 'webfont.js')))

        return `
    <html lang="en" class='theme--documenter-vscode'>

    <head>
        <meta charset="UTF-8">
        <meta name="viewport" content="width=device-width, initial-scale=1.0" />
        <title>FriCAS Documentation Pane</title>
        <link href=${googleFontscss} rel="stylesheet" type="text/css" />
        <link href=${fontawesomecss} rel="stylesheet" type="text/css" />
        <link href=${solidcss} rel="stylesheet" type="text/css" />
        <link href=${brandscss} rel="stylesheet" type="text/css" />
        <link href=${katexcss} rel="stylesheet" type="text/css" />
        <link href=${documenterStylesheetcss} rel="stylesheet" type="text/css">

        <script type="text/javascript">
            WebFontConfig = {
                custom: {
                    families: ['KaTeX_AMS', 'KaTeX_Caligraphic:n4,n7', 'KaTeX_Fraktur:n4,n7','KaTeX_Main:n4,n7,i4,i7', 'KaTeX_Math:i4,i7', 'KaTeX_Script','KaTeX_SansSerif:n4,n7,i4', 'KaTeX_Size1', 'KaTeX_Size2', 'KaTeX_Size3', 'KaTeX_Size4', 'KaTeX_Typewriter'],
                    urls: ['${katexcss}']
                },
            }
        </script>

        <style>
        body {
            word-break: normal;
            overflow-wrap: break-word;
        }
        body:active {
            outline: 1px solid var(--vscode-focusBorder);
        }
        .search {
            position: fixed;
            background-color: var(--vscode-sideBar-background);
            width: 100%;
            padding: 5px;
            display: flex;
            z-index: 2;
        }
        .search input[type="text"] {
            width: 100%;
            background-color: var(--vscode-input-background);
            border: none;
            outline: none;
            color: var(--vscode-input-foreground);
            padding: 4px;
        }
        .search input[type="text"]:focus {
            outline: 1px solid var(--vscode-editorWidget-border);
        }
        button {
            width: 30px;
            margin: 0 5px 0 0;
            display: inline;
            border: none;
            box-sizing: border-box;
            padding: 5px 7px;
            text-align: center;
            cursor: pointer;
            justify-content: center;
            align-items: center;
            background-color: var(--vscode-button-background);
            color: var(--vscode-button-foreground);
            font-family: var(--vscode-font-family);
        }
        button:hover {
            background-color: var(--vscode-button-hoverBackground);
        }

        button:focus {
            outline: 1px solid var(--vscode-focusBorder);
            outline-offset: 0px;
        }
        </style>

        <script src=${webfontjs}></script>
    </head>

    <body>
        <div class="search">
            <button id="home-button" title="Go to Home"><i class="fas fa-home"></i></button>
            <input id="search-input" type="text" placeholder="Search" value="${query.replace(/"/g, '&quot;')}"></input>
            <button id="search-button" title="Search"><i class="fas fa-search"></i></button>
        </div>
        <div class="docs-main" style="padding: 50px 1em 1em 1em">
            <article class="content">
                ${docAsHTML}
            </article>
        </div>
        <script>
            const vscodeApi = acquireVsCodeApi()

            function search(val) {
                if (val) {
                    vscodeApi.postMessage({
                        type: 'search',
                        query: val
                    })
                }
            }
            function onKeyDown(ev) {
                if (ev && ev.key === 'Enter') {
                    const val = document.getElementById('search-input').value
                    search(val)
                }
            }
            const searchInput = document.getElementById('search-input')
            searchInput.addEventListener('keydown', onKeyDown)
            document.getElementById('search-button').addEventListener('click', () => {
                const val = searchInput.value
                search(val)
            })
            // Restore focus and selection at the end
            searchInput.focus()
            if (searchInput.value) {
                searchInput.setSelectionRange(0, searchInput.value.length)
            }

            document.getElementById('home-button').addEventListener('click', () => {
                vscodeApi.postMessage({ type: 'home' })
            })
        </script>
    </body>

    </html>
    `
    }

    setHTML(html: string, pushToHistory: boolean = true) {
        if (pushToHistory && this.backStack[this.backStack.length - 1] !== html) {
            this.backStack.push(html)
        }

        if (this.view) {
            this.view.webview.html = html
        }
    }

    isBrowseBackAvailable() {
        return this.backStack.length > 1
    }

    isBrowseForwardAvailable() {
        return this.forwardStack.length > 0
    }

    browseBack() {
        if (!this.isBrowseBackAvailable()) { return }

        const current = this.backStack.pop()
        if (current) {
            this.forwardStack.push(current)
        }

        const previous = this.backStack[this.backStack.length - 1]
        if (previous) {
            this.setHTML(previous, false)
        }
    }

    browseForward() {
        if (!this.isBrowseForwardAvailable()) { return }

        const next = this.forwardStack.pop()
        if (next) {
            this.setHTML(next, true)
        }
    }

    private getLandingPageMD() {
        const localDoc = vscode.workspace.getConfiguration('fricas').get<string>('documentationFilePath')
        const localDocUrl = localDoc ? (localDoc.startsWith('http://') || localDoc.startsWith('https://') ? localDoc : `https://${localDoc}`) : 'https://gvanuxem.github.io/jlfricas.documentation/api'
        return `
# FriCAS Documentation

Welcome to the FriCAS documentation pane!

You can search for documentation for domains, categories, packages, and operations by using the search bar above.

Alternatively, place your cursor on a word in the editor and use the **FriCAS: Show Documentation** command (shortcut: \`Alt+F Alt+D\`).

### Useful links:
* [jlFriCAS Home Page](https://gvanuxem.github.io/jlfricas)
* [jlFriCAS Documentation](https://gvanuxem.github.io/jlfricas.documentation/)
* [jlFriCAS on GitHub](https://github.com/gvanuxem/jlfricas)
* [FriCAS Local Library Documentation](${localDocUrl})
* [FriCAS API Documentation](https://fricas.github.io/api/)
`
    }

    private isSuppressedNumber(word: string): boolean {
        if (!word) { return false }
        // FriCAS numeric literals:
        // - Decimal integers: 42
        // - Floats: 3.14, 0.0, 1.2e3, 1.e-20, .5
        // - Radix: 16rFF
        // Regex explanation:
        // ((\d+r[0-9a-zA-Z]+)  -> Radix numbers
        // |(\d+\.\d*([eE][+-]?\d+)?) -> Floats starting with digits (require decimal point)
        // |(\.\d+([eE][+-]?\d+)?)) -> Floats starting with a dot
        // |(\d+)) -> Decimal integers
        const fricasNumberRegex = /^((\d+r[0-9a-zA-Z]+)|(\d+\.\d*([eE][+-]?\d+)?)|(\.\d+([eE][+-]?\d+)?)|(\d+))$/

        if (!fricasNumberRegex.test(word)) {
            return false
        }
        // Allow '0' and '1' exactly (as decimal integers)
        if (word === '0' || word === '1') {
            return false
        }
        return true
    }
}
