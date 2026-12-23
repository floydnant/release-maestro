module.exports = {
    displayName: 'maestro-electron',
    preset: '../../jest.preset.js',
    testEnvironment: 'node',
    passWithNoTests: true,
    transform: {
        '^.+\\.[tj]s$': ['ts-jest', { tsconfig: '<rootDir>/tsconfig.spec.json' }],
    },
    transformIgnorePatterns: [
        'node_modules/(?!(?:[.]pnpm/|css-what/|parse5/|entities/|domutils/|dom-serializer/|domhandler/|domelementtype/))',
    ],
    moduleFileExtensions: ['ts', 'js', 'html'],
    coverageDirectory: '../../coverage/apps/maestro-electron',
}
