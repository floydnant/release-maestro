const buildRevision = require('./build-revision.cjs')
const { join } = require('node:path')
const { readFileSync, writeFileSync } = require('node:fs')

/**
 * @param {ReturnType<typeof import('nx-electron/src/utils/electron.config').getElectronWebpackConfig>} config
 * @param {{ normalizedOptions: import('nx-electron/src/executors/build/executor').NormalizedBuildElectronBuilderOptions }} context
 */
module.exports = (config, { normalizedOptions }) => {
    config.context = join(__dirname, '../..')

    if (normalizedOptions.optimization) {
        config.devtool = 'hidden-nosources-source-map'
        // Nx creates the manifest before webpack. Discard retired preloads and
        // maps so incremental packaging cannot pick them up through a glob.
        config.output = { ...config.output, clean: { keep: /^package\.json$/ } }
    }
    const revision = buildRevision()
    if (revision) {
        config.plugins ??= []
        config.plugins.push({
            apply(compiler) {
                new compiler.webpack.DefinePlugin({
                    __BUILD_REVISION__: JSON.stringify(revision),
                }).apply(compiler)
            },
        })
    }

    // The sandboxed preload imports the IPC schemas and cannot require npm packages.
    if (Array.isArray(config.externals)) {
        config.externals = config.externals.map(externalize => {
            if (typeof externalize !== 'function') return externalize
            return (data, callback) => (data.request === 'zod' ? callback() : externalize(data, callback))
        })
    }

    if (normalizedOptions.generatePackageJson) {
        // Nx's generated manifest defaults to 0.0.1 in this integrated workspace.
        const manifestPath = join(normalizedOptions.outputPath, 'package.json')
        const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'))
        const rootManifest = JSON.parse(readFileSync(join(config.context, 'package.json'), 'utf8'))
        manifest.version = rootManifest.version
        writeFileSync(manifestPath, JSON.stringify(manifest, null, 2))
    }

    for (const rule of config.module?.rules ?? []) {
        if (rule && typeof rule === 'object' && rule.loader?.includes('ts-loader')) {
            if (typeof rule.options === 'string') throw new Error('Expected ts-loader options as an object')
            rule.options = {
                ...rule.options,
                context: config.context,
                happyPackMode: true,
            }
        }
    }

    return config
}
