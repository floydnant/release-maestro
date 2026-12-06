import { builtinModules } from 'node:module'
import baseConfig from '../../eslint.config.mjs'

const privilegedModuleNames = [...new Set(['electron', ...builtinModules.map(name => name.split('/')[0])])]
const privilegedModulePattern = `^(node:|(${privilegedModuleNames.join('|')})($|\\u002F))`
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
                            group: ['electron', 'electron/*', 'node:*', ...builtinModules],
                            allowTypeImports: true,
                            message: runtimeImportMessage,
                        },
                    ],
                },
            ],
            'no-restricted-syntax': [
                'error',
                {
                    selector: `ImportExpression[source.value=/${privilegedModulePattern}/], CallExpression[callee.name="require"][arguments.0.value=/${privilegedModulePattern}/]`,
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
