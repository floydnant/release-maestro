// Git includes dot-directories and files that TypeScript's wildcard discovery can skip,
// such as a JavaScript file with a sibling declaration. It also knows the ignored build outputs.
import { execFileSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import ts from 'typescript'

const root = process.cwd()
const extensions = ['*.js', '*.cjs', '*.mjs', '*.jsx']
const sources = execFileSync(
    'git',
    ['ls-files', '-z', '--cached', '--others', '--exclude-standard', '--', ...extensions],
    { encoding: 'utf8' },
)
    .split('\0')
    .filter(path => path && existsSync(path))

const configPath = 'jsconfig.json'
const { config, error } = ts.readConfigFile(configPath, ts.sys.readFile)
const project = ts.parseJsonConfigFileContent(
    { ...config, include: [], files: [...(config?.files ?? []), ...sources] },
    ts.sys,
    root,
    {},
    configPath,
)
const program = ts.createProgram(project.fileNames, project.options)
const diagnostics = [...(error ? [error] : []), ...project.errors, ...ts.getPreEmitDiagnostics(program)]

const unchecked = sources.filter(path => {
    const source = program.getSourceFile(path)
    if (!source) return true
    const comments = ts.getLeadingCommentRanges(source.text, 0) ?? []
    return comments.some(({ pos, end }) =>
        /^\/\/\/?\s*@ts-nocheck(?:[\s:]|$)/i.test(source.text.slice(pos, end)),
    )
})
for (const path of unchecked) console.error(`${path}: repository JavaScript must be type-checked`)

if (diagnostics.length) {
    process.stderr.write(
        ts.formatDiagnostics(diagnostics, {
            getCurrentDirectory: () => root,
            getCanonicalFileName: path => path,
            getNewLine: () => ts.sys.newLine,
        }),
    )
}
if (unchecked.length || diagnostics.length) process.exitCode = 1
else {
    console.log(`Type-checked ${sources.length} JavaScript files.`)
}
