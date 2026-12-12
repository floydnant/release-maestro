import { builtinModules } from 'node:module'
import baseConfig, { moduleBoundarySyntax, templateImports } from '../../eslint.config.mjs'

const privilegedModulePatterns = ['electron', 'electron/*', 'node:*', ...builtinModules]
// Unicode slash escapes keep module paths inside esquery's regex literal.
const privilegedModulePattern = `^(${privilegedModulePatterns
    .map(pattern =>
        pattern
            .replace(/[.+?^${}()|[\]\\]/g, '\\$&')
            .replaceAll('*', '.*')
            .replaceAll('/', '\\u002F'),
    )
    .join('|')})$`
const runtimeImportMessage =
    'Shared contracts must run in both processes. Keep privileged operations in the main process; import their types with import type.'

/** @satisfies {import('../../eslint.config.mjs').FlatConfig[]} */
const config = [
    ...baseConfig,
    {
        files: ['**/*.ts'],
        rules: {
            '@typescript-eslint/no-restricted-imports': [
                'error',
                {
                    patterns: [
                        {
                            regex: privilegedModulePattern,
                            caseSensitive: true,
                            allowTypeImports: true,
                            message: runtimeImportMessage,
                        },
                    ],
                },
            ],
            'no-restricted-syntax': [
                'error',
                moduleBoundarySyntax,
                {
                    selector: [
                        ...templateImports(privilegedModulePattern, { fixed: true }),
                        ...templateImports(String.raw`^(node:|electron\u002F)`),
                        `ImportExpression[source.value=/${privilegedModulePattern}/]`,
                        `CallExpression[callee.name="require"][arguments.0.value=/${privilegedModulePattern}/]`,
                    ].join(', '),
                    message: runtimeImportMessage,
                },
            ],
        },
    },
    {
        files: ['**/package.json'],
        rules: {
            '@nx/dependency-checks': [
                'error',
                {
                    ignoredFiles: ['{projectRoot}/eslint.config.{js,cjs,mjs,ts,cts,mts}'],
                    // `electron` is imported type-only by the IPC contract wrappers
                    // (`src/ipc/*`) and erased at runtime, so it is not a runtime dependency.
                    ignoredDependencies: ['tslib', 'electron'],
                },
            ],
        },
    },
]

export default config
