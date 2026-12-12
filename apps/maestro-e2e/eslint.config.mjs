import playwright from 'eslint-plugin-playwright'
import baseConfig from '../../eslint.config.mjs'

/** @satisfies {import('../../eslint.config.mjs').FlatConfig[]} */
const config = [
    ...baseConfig,
    {
        ...playwright.configs['flat/recommended'],
        files: ['**/*.spec.ts'],
    },
    {
        files: ['**/*.ts', '**/*.js'],
        // Override or add rules here
        rules: {},
    },
]

export default config
