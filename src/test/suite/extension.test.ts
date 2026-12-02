import * as assert from 'assert'
import * as fs from 'fs'
import * as path from 'path'
import * as ext from '../../extension'
import { parseDiagnosticLines } from '../../compiler'
import { findOperationLineInSpad } from '../../definition'
import { DocumentationViewProvider } from '../../docbrowser/documentation'
import { inferSpadConstructorAtLine } from '../../interactive/modules'
import { continuationRegex, countUnclosedBrackets } from '../../outline'

suite('FriCAS Indentation Rules', () => {
    test('repeat loops', () => {
        assert.strictEqual(ext.increaseIndentPattern.test('for i in 1..10 repeat'), true)
        assert.strictEqual(ext.increaseIndentPattern.test('  while x > 0 repeat'), true)
        assert.strictEqual(ext.increaseIndentPattern.test('repeat'), true)
        assert.strictEqual(ext.increaseIndentPattern.test('-- for i in 1..10 repeat'), false)
    })

    test('conditionals and exception blocks', () => {
        assert.strictEqual(ext.increaseIndentPattern.test('if x > 0 then'), true)
        assert.strictEqual(ext.increaseIndentPattern.test('else'), true)
        assert.strictEqual(ext.increaseIndentPattern.test('try'), true)
        assert.strictEqual(ext.increaseIndentPattern.test('finally'), true)
        assert.strictEqual(ext.increaseIndentPattern.test('catch'), true)
        assert.strictEqual(ext.decreaseIndentPattern.test('else'), true)
        assert.strictEqual(ext.decreaseIndentPattern.test('finally'), true)
        assert.strictEqual(ext.decreaseIndentPattern.test('catch'), true)
        assert.strictEqual(ext.decreaseIndentPattern.test('  else'), true)
        assert.strictEqual(ext.decreaseIndentPattern.test('}'), true)
        assert.strictEqual(ext.decreaseIndentPattern.test(']'), true)
        assert.strictEqual(ext.decreaseIndentPattern.test(')'), true)
    })

    test('function and macro definitions', () => {
        assert.strictEqual(ext.increaseIndentPattern.test('f(x) =='), true)
        assert.strictEqual(ext.increaseIndentPattern.test('f(x: Integer): Integer =='), true)
        assert.strictEqual(ext.increaseIndentPattern.test('myMacro(a, b) ==>'), true)
        assert.strictEqual(ext.increaseIndentPattern.test('x := 1'), false)
        assert.strictEqual(ext.increaseIndentPattern.test('x := '), true)
    })

    test('SPAD structural blocks', () => {
        assert.strictEqual(ext.increaseIndentPattern.test('MyDomain(): Exports == Implementation where'), true)
        assert.strictEqual(ext.increaseIndentPattern.test('Exports ==> with'), true)
        assert.strictEqual(ext.increaseIndentPattern.test('Implementation ==> add'), true)
        assert.strictEqual(ext.increaseIndentPattern.test('{'), true)
        assert.strictEqual(ext.increaseIndentPattern.test('('), true)
        assert.strictEqual(ext.increaseIndentPattern.test('['), true)
    })
})

suite('FriCAS Compiler Diagnostic Parser', () => {
    test('parses compiler syntax error with line number', () => {
        const sampleOutput = `
   Compiling FriCAS source code from file /tmp/test.spad using Spad compiler
   Line 42: syntax error at or near '=='
`
        const diagnostics = parseDiagnosticLines(sampleOutput)
        assert.strictEqual(diagnostics.length, 1)
        assert.strictEqual(diagnostics[0].line, 41)
        assert.strictEqual(diagnostics[0].isError, true)
        assert.ok(diagnostics[0].message.includes('syntax error'))
    })

    test('parses compiler fatal error with "on line N"', () => {
        const sampleOutput = `
   >> Error: Undefined symbol 'Foo' on line 15
`
        const diagnostics = parseDiagnosticLines(sampleOutput)
        assert.strictEqual(diagnostics.length, 1)
        assert.strictEqual(diagnostics[0].line, 14)
        assert.strictEqual(diagnostics[0].isError, true)
    })

    test('parses compiler warning with bracket line number [N]', () => {
        const sampleOutput = `
   [10] warning: unused variable 'k' in function 'bar'
`
        const diagnostics = parseDiagnosticLines(sampleOutput)
        assert.strictEqual(diagnostics.length, 1)
        assert.strictEqual(diagnostics[0].line, 9)
        assert.strictEqual(diagnostics[0].isError, false)
    })

    test('ignores non-error compilation output', () => {
        const sampleOutput = `
   Compiling FriCAS source code from file /tmp/test.spad using Spad compiler
   Processing /tmp/test.spad
   0 error(s), 0 warning(s)
`
        const diagnostics = parseDiagnosticLines(sampleOutput)
        assert.strictEqual(diagnostics.length, 0)
    })
})

suite('FriCAS Numeric Literals Syntax', () => {
    const grammarPath = path.resolve(__dirname, '../../../syntaxes/fricas.vscode.json')
    const grammar = JSON.parse(fs.readFileSync(grammarPath, 'utf8'))
    const numberPatterns: Array<{ match: string; name: string }> = grammar.repository.number.patterns

    const radixPattern = new RegExp(numberPatterns.find(p => p.name === 'constant.numeric.radix.fricas')!.match)
    const floatPatterns = numberPatterns
        .filter(p => p.name === 'constant.numeric.float.fricas')
        .map(p => new RegExp(p.match))
    const integerPattern = new RegExp(numberPatterns.find(p => p.name === 'constant.numeric.integer.fricas')!.match)

    const matchesFloat = (text: string) => floatPatterns.some(p => p.test(text))
    const matchesInteger = (text: string) => integerPattern.test(text)
    const matchesRadix = (text: string) => radixPattern.test(text)

    test('floating point numbers with scientific notation and dot', () => {
        assert.strictEqual(matchesFloat('1.e-20'), true)
        assert.strictEqual(matchesFloat('1.E-20'), true)
        assert.strictEqual(matchesFloat('1.e2'), true)
        assert.strictEqual(matchesFloat('1.E2'), true)
        assert.strictEqual(matchesFloat('1.3e11'), true)
        assert.strictEqual(matchesFloat('1.3E11'), true)
        assert.strictEqual(matchesFloat('1.3e-11'), true)
        assert.strictEqual(matchesFloat('1.3e+11'), true)
        assert.strictEqual(matchesFloat('1.0e-20'), true)
        assert.strictEqual(matchesFloat('1.0E-20'), true)
        assert.strictEqual(matchesFloat('1.0'), true)
        assert.strictEqual(matchesFloat('1.'), true)
    })

    test('floating point numbers with leading dot', () => {
        assert.strictEqual(matchesFloat('.5'), true)
        assert.strictEqual(matchesFloat('.5e-2'), true)
        assert.strictEqual(matchesFloat('.5E-2'), true)
        assert.strictEqual(matchesFloat('.5e2'), true)
    })

    test('integers and numbers without dot are not floats in jlFriCAS', () => {
        assert.strictEqual(matchesFloat('1e-20'), false)
        assert.strictEqual(matchesFloat('1E-20'), false)
        assert.strictEqual(matchesFloat('1e2'), false)
        assert.strictEqual(matchesFloat('1E2'), false)
        assert.strictEqual(matchesFloat('42'), false)
        assert.strictEqual(matchesInteger('42'), true)
    })

    test('range operator 1..10 is not matched as float', () => {
        assert.strictEqual(matchesFloat('1..10'), false)
    })

    test('radix numbers', () => {
        assert.strictEqual(matchesRadix('16rFF'), true)
        assert.strictEqual(matchesFloat('16rFF'), false)
    })
})

suite('FriCAS Outline Line Continuation and Brackets', () => {
    test('detects underscore continuation lines', () => {
        assert.strictEqual(continuationRegex.test('    extract_brace(s : String, pos : Integer) : _'), true)
        assert.strictEqual(continuationRegex.test('    listConstructors : Symbol -> Record(categories: List(Symbol), _  '), true)
        assert.strictEqual(continuationRegex.test('foo__'), false) // __ is escaped underscore
        assert.strictEqual(continuationRegex.test('foo___'), true)  // ___ is escaped underscore + unescaped _
        assert.strictEqual(continuationRegex.test('normal line without underscore'), false)
    })

    test('counts unclosed brackets and handles strings/comments', () => {
        assert.strictEqual(countUnclosedBrackets('extract_brace(s : String, pos : Integer) : _'), 0)
        assert.strictEqual(countUnclosedBrackets('alg_exquo(a : MP, b : MP, lm : LMP, xvars : List OV,'), 1)
        assert.strictEqual(countUnclosedBrackets('alg_exquo(a : MP, b : MP, lm : LMP, xvars : List OV, zvars : List OV) : Union(MP, "failed") =='), 0)
        assert.strictEqual(countUnclosedBrackets('msg := "unclosed ( paren in string"'), 0)
        assert.strictEqual(countUnclosedBrackets('x := 1 -- (comment with open paren'), 0)
        assert.strictEqual(countUnclosedBrackets('++ docstring with open ( paren'), 0)
        assert.strictEqual(countUnclosedBrackets('nested [{(brackets)}]'), 0)
        assert.strictEqual(countUnclosedBrackets('nested [{(open'), 3)
    })
})

suite('FriCAS Documentation Browser Helpers', () => {
    const provider = new DocumentationViewProvider({} as any)

    test('formats constructor list into markdown sections with command links', () => {
        const raw = '[categories = [MatrixCategory], domains = [Matrix, SquareMatrix], packages = []]'
        const formatted = provider.formatConstructorList(raw)
        assert.ok(formatted.includes('### Categories (1)'))
        assert.ok(formatted.includes('### Domains (2)'))
        assert.ok(!formatted.includes('### Packages'))
        assert.ok(formatted.includes('[`Matrix`](command:language-fricas.search-word?'))
    })

    test('formats search documentation results with constructor links', () => {
        const raw = 'From: MatrixCategory(R,Row,Col)\ndeterminant(m) returns the determinant.'
        const formatted = provider.formatSearchDocResult(raw)
        assert.ok(formatted.includes('[`MatrixCategory`](command:language-fricas.search-word?'))
        assert.ok(formatted.includes('determinant(m)'))
    })

    test('formats operation documentation Signature, From, and Where as markdown bullets', () => {
        const raw = [
            'complexNormalize(f) rewrites f.',
            'Signature: F -> F',
            'From: ComplexTrigonometricManipulations(R,F)',
            'Where:',
            '  R : Join(IntegralDomain,ComparableRepresentation)',
            '  F : FunctionSpace(Complex(R))',
            '',
            'empty() creates an aggregate.',
            'Signature: () -> %',
            'From: Aggregate'
        ].join('\n')
        const formatted = provider.formatOperationDocResult(raw)
        assert.ok(formatted.includes('- **Signature**: `F -> F`'))
        assert.ok(formatted.includes('- **From**: [`ComplexTrigonometricManipulations`](command:language-fricas.open-constructor?'))
        assert.ok(formatted.includes('- **Where**:'))
        assert.ok(formatted.includes('  - `R` : Join([`IntegralDomain`](command:language-fricas.open-constructor?'))
        assert.ok(formatted.includes('[`ComparableRepresentation`](command:language-fricas.open-constructor?'))
        assert.ok(formatted.includes('  - `F` : [`FunctionSpace`](command:language-fricas.open-constructor?'))
        assert.ok(formatted.includes('[`Complex`](command:language-fricas.open-constructor?'))
        assert.ok(formatted.includes('---'))
        assert.ok(formatted.includes('- **From**: [`Aggregate`](command:language-fricas.open-constructor?'))
    })

    test('filters evaluation errors in cleanReplDocResult', () => {
        assert.strictEqual((provider as any).cleanReplDocResult('Evaluation Error: invalid pattern'), '')
        assert.strictEqual((provider as any).cleanReplDocResult('>> Error: something'), '')
        assert.strictEqual((provider as any).cleanReplDocResult('"hello\\nworld"\nType: String'), 'hello\nworld')
    })
})

suite('FriCAS Module Detection', () => {
    test('infers enclosing )abbrev constructor name', () => {
        const lines = [
            ')abbrev package SDOC SpadDoc',
            'SpadDoc : Exports == Implementation where',
            '  foo() == 1',
            ')abbrev domain MYDOM MyDomain',
            'MyDomain(R : Ring) : Exports == Implementation where',
            '  bar() == 2'
        ]
        assert.strictEqual(inferSpadConstructorAtLine(i => lines[i], 2), 'SpadDoc')
        assert.strictEqual(inferSpadConstructorAtLine(i => lines[i], 5), 'MyDomain')
    })

    test('falls back to Main when no )abbrev is above cursor', () => {
        const lines = ['x := 1 + 1', 'y := x * 2']
        assert.strictEqual(inferSpadConstructorAtLine(i => lines[i], 1), 'Main')
    })
})

suite('FriCAS Operation Definition Lookup', () => {
    const sampleSpad = [
        ')abbrev category MATCAT MatrixCategory',
        'MatrixCategory(R, Row, Col) : Category == Definition where',
        '    determinant : % -> R',
        '  add',
        '    determinant(m) == 0',
        ')abbrev domain MATRIX Matrix',
        'Matrix(R) : Exports == Implementation where',
        '    determinant : % -> R'
    ].join('\n')

    test('finds operation implementation line within its origin constructor', () => {
        assert.strictEqual(findOperationLineInSpad(sampleSpad, 'MatrixCategory', 'determinant'), 4)
    })

    test('falls back to signature line when implementation is absent in origin', () => {
        assert.strictEqual(findOperationLineInSpad(sampleSpad, 'Matrix', 'determinant'), 7)
    })

    test('handles default package & suffix in origin constructor', () => {
        assert.strictEqual(findOperationLineInSpad(sampleSpad, 'MatrixCategory&', 'determinant'), 4)
    })

    test('skips operation call lines and jumps to == definition', () => {
        const callAndDef = [
            ')abbrev package JUF JLUtilityFunctions',
            'JLUtilityFunctions() : Exports == Implementation where',
            '  Exports ==> with',
            '    jlEvalString : String -> Void',
            '  Implementation ==> add',
            '    jlDefined?(str) ==',
            '      jlEvalString(concat(["isdefined(", str, ")"]))',
            '    jlEvalString(s : String) : Void == jl_eval_string(s)$Lisp'
        ].join('\n')
        assert.strictEqual(findOperationLineInSpad(callAndDef, 'JLUtilityFunctions', 'jlEvalString'), 7)
    })

    test('strict mode returns -1 for alias/inherited origins without own definition or signature', () => {
        const aliasSpad = [
            ')abbrev domain NARB NMArbField',
            'NMArbField(p) : Exports == Implementation where',
            '  Implementation ==> add',
            '    atan(x) == junfunc("atan", x)',
            ')abbrev domain NRB NMRealBall',
            'NMRealBall() == NMArbField(256)'
        ].join('\n')
        assert.strictEqual(findOperationLineInSpad(aliasSpad, 'NMRealBall', 'atan', true), -1)
        assert.strictEqual(findOperationLineInSpad(aliasSpad, 'NMArbField', 'atan', true), 3)
    })

    test('matches juxtaposition operation definitions like acos x == ...', () => {
        const juxtaSpad = [
            ')abbrev domain SF DoubleFloat',
            'DoubleFloat() : Exports == Implementation where',
            '  Implementation ==> add',
            '    acos x == checkComplex ACOS(x)$Lisp'
        ].join('\n')
        assert.strictEqual(findOperationLineInSpad(juxtaSpad, 'DoubleFloat', 'acos', true), 3)
    })
})

