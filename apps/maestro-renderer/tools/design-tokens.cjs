const fs = require('node:fs')
const path = require('node:path')
const { tokenPolicy, scanStyleSource, reportStyleDiagnostics } = require('./design-token-styles.cjs')

const projectRoot = path.resolve(__dirname, '..')
const sourceDir = path.join(projectRoot, 'design-tokens')
const generatedCssPath = path.join(projectRoot, 'src/styles/design-tokens.generated.css')
const generatedTsPath = path.join(projectRoot, 'src/app/shared/design-tokens.generated.ts')
const generatedElectronTsPath = path.resolve(
    projectRoot,
    '../maestro-electron/src/app/design-tokens.generated.ts',
)
const sourceFiles = ['foundations.json', 'semantic.dark.json', 'contrast-pairs.json']
const minimumContrastRatio = 3.5

/** @typedef {Record<string, unknown>} TokenGroup */
/**
 * @typedef {{ foundations: TokenGroup, semantic: { color: TokenGroup, typography: TokenGroup },
 *             contrastPairs: [string, string][] }} TokenSources
 */

/** @param {string} message */
const red = message => `\u001B[31m${message}\u001B[39m`

/** @param {string} file @returns {unknown} */
const readJson = file => JSON.parse(fs.readFileSync(path.join(sourceDir, file), 'utf8'))

/** @param {unknown} value @returns {value is TokenGroup} */
const isObject = value => value !== null && typeof value === 'object' && !Array.isArray(value)

/**
 * @param {unknown} value
 * @param {string[]} [prefix]
 * @param {Record<string, string>} [result]
 * @returns {Record<string, string>}
 */
const flatten = (value, prefix = [], result = {}) => {
    if (!isObject(value)) {
        const key = prefix.join('.')
        if (key in result) throw new Error(`Duplicate token: ${key}`)
        if (typeof value !== 'string') throw new Error(`Token values must be strings: ${key}`)
        result[key] = value
        return result
    }

    for (const [key, child] of Object.entries(value)) flatten(child, [...prefix, key], result)
    return result
}

/** @param {unknown} value @param {string} tokenPath @returns {unknown} */
const getPath = (value, tokenPath) =>
    tokenPath.split('.').reduce((current, segment) => {
        if (!isObject(current) || !(segment in current)) throw new Error(`Missing token: ${tokenPath}`)
        return current[segment]
    }, value)

const aliasPattern = /^\{([^}]+)\}$/

/**
 * @param {unknown} value
 * @param {TokenGroup} foundations
 * @param {string[]} [stack]
 * @returns {string}
 */
const resolveValue = (value, foundations, stack = []) => {
    if (typeof value !== 'string') throw new Error(`Token values must be strings: ${String(value)}`)
    const match = value.match(aliasPattern)
    if (!match) return value

    const tokenPath = match[1]
    if (stack.includes(tokenPath))
        throw new Error(`Circular token alias: ${[...stack, tokenPath].join(' -> ')}`)
    return resolveValue(getPath(foundations, tokenPath), foundations, [...stack, tokenPath])
}

/** @param {string} tokenPath */
const cssName = tokenPath =>
    tokenPath
        .replace(/\./g, '-')
        .replace(/([a-z0-9])([A-Z])/g, '$1-$2')
        .toLowerCase()

/** @param {string} value */
const hexToRgb = value => {
    const match = /^#([\da-f]{2})([\da-f]{2})([\da-f]{2})$/i.exec(value)
    if (!match) return null
    return match.slice(1).map(channel => Number.parseInt(channel, 16))
}

/** @param {number} p @param {number} q @param {number} hue */
const hueToRgb = (p, q, hue) => {
    if (hue < 0) hue += 1
    if (hue > 1) hue -= 1
    if (hue < 1 / 6) return p + (q - p) * 6 * hue
    if (hue < 1 / 2) return q
    if (hue < 2 / 3) return p + (q - p) * (2 / 3 - hue) * 6
    return p
}

/** @param {string} value */
const hslToRgb = value => {
    const match = /^hsl\(\s*([\d.]+)(?:deg)?\s+([\d.]+)%\s+([\d.]+)%\s*\)$/i.exec(value)
    if (!match) return null

    const hue = Number(match[1]) / 360
    const saturation = Number(match[2]) / 100
    const lightness = Number(match[3]) / 100

    if (saturation === 0) {
        const channel = lightness * 255
        return [channel, channel, channel]
    }

    const q = lightness < 0.5 ? lightness * (1 + saturation) : lightness + saturation - lightness * saturation
    const p = 2 * lightness - q

    return [hueToRgb(p, q, hue + 1 / 3) * 255, hueToRgb(p, q, hue) * 255, hueToRgb(p, q, hue - 1 / 3) * 255]
}

/** @param {string} value */
const colorToRgb = value => {
    const rgb = hexToRgb(value) ?? hslToRgb(value)
    if (!rgb) throw new Error(`Contrast validation requires a hex or hsl color, received: ${value}`)
    return rgb
}

/** @param {string} value */
const colorToHex = value =>
    `#${colorToRgb(value)
        .map(channel => Math.round(channel).toString(16).padStart(2, '0'))
        .join('')}`

/** @param {string} value */
const luminance = value => {
    const channels = colorToRgb(value).map(channel => {
        const normalized = channel / 255
        return normalized <= 0.04045 ? normalized / 12.92 : ((normalized + 0.055) / 1.055) ** 2.4
    })
    return 0.2126 * channels[0] + 0.7152 * channels[1] + 0.0722 * channels[2]
}

/** @param {string} foreground @param {string} background */
const contrastRatio = (foreground, background) => {
    const values = [luminance(foreground), luminance(background)].sort((a, b) => b - a)
    return (values[0] + 0.05) / (values[1] + 0.05)
}

/** @param {TokenSources} sources */
const generate = ({ foundations, semantic, contrastPairs }) => {
    const flatFoundations = flatten(foundations)
    const flatSemanticColors = flatten(semantic.color)
    const flatTypography = flatten(semantic.typography)

    const resolvedSemanticColors = Object.fromEntries(
        Object.entries(flatSemanticColors).map(([name, value]) => [name, resolveValue(value, foundations)]),
    )

    for (const [foregroundPath, backgroundPath] of contrastPairs) {
        const foreground = resolvedSemanticColors[foregroundPath]
        const background = resolvedSemanticColors[backgroundPath]
        if (!foreground || !background)
            throw new Error(`Unknown contrast pair: ${foregroundPath}, ${backgroundPath}`)
        const ratio = contrastRatio(foreground, background)
        if (ratio < minimumContrastRatio) {
            throw new Error(
                `Project contrast minimum failed for ${foregroundPath} on ${backgroundPath}: ${ratio.toFixed(2)}:1; expected at least ${minimumContrastRatio.toFixed(2)}:1`,
            )
        }
    }

    const foundationLines = Object.entries(flatFoundations)
        .map(([name, value]) => `    --foundation-${cssName(name)}: ${value};`)
        .join('\n')
    const semanticColorLines = Object.entries(flatSemanticColors)
        .map(([name, value]) => {
            const match = value.match(aliasPattern)
            const cssValue = match ? `var(--foundation-${cssName(match[1])})` : value
            return `    --color-${cssName(name)}: ${cssValue};`
        })
        .join('\n')
    const typographyLines = Object.entries(flatTypography)
        .map(([name, value]) => {
            const match = value.match(aliasPattern)
            const cssValue = match ? `var(--foundation-${cssName(match[1])})` : value
            return `    --type-${cssName(name)}: ${cssValue};`
        })
        .join('\n')
    const typographyNames = Object.keys(semantic.typography)
    const typographySource = typographyNames.length
        ? `@source inline("${typographyNames.map(name => `type-${name}`).join(' ')}");\n\n`
        : ''
    const typographyClasses = typographyNames
        .map(
            name => `@utility type-${name} {
    font-family: var(--type-${cssName(name)}-family);
    font-size: var(--type-${cssName(name)}-size);
    font-weight: var(--type-${cssName(name)}-weight);
    line-height: var(--type-${cssName(name)}-line-height);
    letter-spacing: var(--type-${cssName(name)}-letter-spacing);
}`,
        )
        .join('\n\n')

    // Clear the replaced scales, including v4's numeric spacing multiplier. Inline aliases
    // keep utility declarations pointing at the same runtime tokens as the compatibility config.
    const themeLines = [
        '    --spacing: initial;',
        ...['spacing', 'radius', 'shadow', 'opacity'].map(namespace => `    --${namespace}-*: initial;`),
    ]
    for (const [group, namespace] of [
        ['spacing', 'spacing'],
        ['radius', 'radius'],
        ['opacity', 'opacity'],
        ['shadow', 'shadow'],
        ['motion.duration', 'transition-duration'],
        ['motion.easing', 'ease'],
    ]) {
        /** @type {unknown} */
        let values = foundations
        for (const segment of group.split('.')) values = isObject(values) ? values[segment] : undefined
        if (!isObject(values)) continue
        for (const name of Object.keys(values)) {
            // Tailwind escapes decimal scale keys as underscores, independently of CSS token names.
            const themeName = name.replace(/\./g, '_')
            themeLines.push(`    --${namespace}-${themeName}: var(--foundation-${cssName(`${group}.${name}`)});`)
        }
    }
    for (const name of Object.keys(semantic.typography)) {
        for (const [property, suffix] of [
            ['size', ''],
            ['lineHeight', '--line-height'],
            ['letterSpacing', '--letter-spacing'],
        ]) {
            themeLines.push(`    --text-${name}${suffix}: var(--type-${cssName(`${name}.${property}`)});`)
        }
    }
    const motionLines = themeLines
        .filter(line => /^    --(?:transition-duration|ease)-/.test(line))
        .map(line => line.replace('--transition-duration-', '--duration-'))
    const css = `/* Generated by tools/design-tokens.cjs. Do not edit. */
:root {
${foundationLines}
}

:root,
[data-theme='dark'] {
${semanticColorLines}
${typographyLines}
}

@theme static {
${semanticColorLines}
${motionLines.join('\n')}
}

@theme inline static {
${themeLines.filter(line => !line.startsWith('    --ease-')).join('\n')}
}

${typographySource}${typographyClasses}
`

    const colorIdentifiers = Object.keys(flatSemanticColors)
    const foundationIdentifiers = Object.keys(flatFoundations)
    /** @param {string} prefix */
    const identifiersFor = prefix =>
        foundationIdentifiers.filter(identifier => identifier.startsWith(`${prefix}.`))
    const ts = `// Generated by tools/design-tokens.cjs. Do not edit.
const cssName: (tokenPath: string) => string = ${cssName.toString()}

export const semanticColorIdentifiers = ${JSON.stringify(colorIdentifiers, null, 4)} as const

export type SemanticColorIdentifier = (typeof semanticColorIdentifiers)[number]

export const semanticColor = (identifier: SemanticColorIdentifier): string =>
    \`var(--color-\${cssName(identifier)})\`

export const contrastPairs = ${JSON.stringify(contrastPairs, null, 4)} as const

export const foundationColorIdentifiers = ${JSON.stringify(identifiersFor('color'), null, 4)} as const
export const spacingTokenIdentifiers = ${JSON.stringify(identifiersFor('spacing'), null, 4)} as const
export const radiusTokenIdentifiers = ${JSON.stringify(identifiersFor('radius'), null, 4)} as const
export const sizeTokenIdentifiers = ${JSON.stringify(identifiersFor('size'), null, 4)} as const
export const opacityTokenIdentifiers = ${JSON.stringify(identifiersFor('opacity'), null, 4)} as const
export const shadowTokenIdentifiers = ${JSON.stringify(identifiersFor('shadow'), null, 4)} as const
export const typographyVariantIdentifiers = ${JSON.stringify(Object.keys(semantic.typography), null, 4)} as const

export const foundationToken = (identifier: string): string =>
    \`var(--foundation-\${cssName(identifier)})\`
`
    const electronTs = `// Generated by tools/design-tokens.cjs. Do not edit.
export const nativeWindowBackgroundColor = '${colorToHex(resolvedSemanticColors['background.canvas'])}'
`

    return {
        css,
        electronTs,
        ts,
    }
}

/** @param {unknown} pair @returns {pair is [string, string]} */
const isContrastPair = pair =>
    Array.isArray(pair) && pair.length === 2 && pair.every(token => typeof token === 'string')

const generatedFiles = () => {
    const foundations = readJson(sourceFiles[0])
    const semantic = readJson(sourceFiles[1])
    const contrastPairs = readJson(sourceFiles[2])
    if (!isObject(foundations)) throw new Error('Expected a foundation token group')
    if (!isObject(semantic) || !isObject(semantic.color) || !isObject(semantic.typography)) {
        throw new Error('Expected semantic color and typography token groups')
    }
    if (!Array.isArray(contrastPairs) || !contrastPairs.every(isContrastPair)) {
        throw new Error('Expected foreground and background token names in each contrast pair')
    }
    const output = generate({
        foundations,
        semantic: { color: semantic.color, typography: semantic.typography },
        contrastPairs,
    })
    return [
        [generatedCssPath, output.css],
        [generatedTsPath, output.ts],
        [generatedElectronTsPath, output.electronTs],
    ]
}

/** @param {string} value */
const normalizeLineEndings = value => value.replace(/\r\n/g, '\n')

const writeGenerated = () => {
    for (const [file, contents] of generatedFiles()) {
        fs.mkdirSync(path.dirname(file), { recursive: true })
        fs.writeFileSync(file, contents)
    }
}

const watchGenerated = () => {
    /** @type {NodeJS.Timeout | undefined} */
    let timeout
    /** @param {string} reason */
    const run = reason => {
        clearTimeout(timeout)
        timeout = setTimeout(() => {
            try {
                writeGenerated()
                console.log(`[design-tokens] generated after ${reason}`)
            } catch (error) {
                console.error(`[design-tokens] generation failed after ${reason}`)
                console.error(error)
            }
        }, 75)
    }

    writeGenerated()
    console.log(`[design-tokens] watching ${sourceFiles.join(', ')}`)

    for (const file of sourceFiles) {
        fs.watch(path.join(sourceDir, file), { persistent: true }, eventType => {
            run(`${eventType} ${file}`)
        })
    }
}

const checkGenerated = () => {
    for (const [file, expected] of generatedFiles()) {
        if (
            !fs.existsSync(file) ||
            normalizeLineEndings(fs.readFileSync(file, 'utf8')) !== normalizeLineEndings(expected)
        ) {
            throw new Error(`Generated design tokens are stale: ${path.relative(projectRoot, file)}`)
        }
    }
}

const checkRawColorUsage = () => {
    const sourceRoot = path.join(projectRoot, 'src/app')
    const rawPattern =
        /\b(?:bg|text|border|ring|accent|from|to)-(?:purple|green|neutral|danger|warning|tinted|primary|secondary|submit|blue)-\d+\b/
    /** @type {string[]} */
    const violations = []

    /** @param {string} directory */
    const visit = directory => {
        for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
            const file = path.join(directory, entry.name)
            if (entry.isDirectory()) visit(file)
            else if (/\.(?:html|css|ts)$/.test(entry.name) && !entry.name.endsWith('.spec.ts')) {
                fs.readFileSync(file, 'utf8')
                    .split('\n')
                    .forEach((line, index) => {
                        if (rawPattern.test(line)) {
                            violations.push(`${path.relative(projectRoot, file)}:${index + 1}`)
                        }
                    })
            }
        }
    }

    visit(sourceRoot)
    if (violations.length) throw new Error(`Raw foundation color utilities found:\n${violations.join('\n')}`)

    const appRoutes = fs.readFileSync(path.join(projectRoot, 'src/app/app.routes.ts'), 'utf8')
    if (appRoutes.includes('design-system') && !/webEnv\.production\s*\?\s*\[\]/.test(appRoutes)) {
        throw new Error('The design-system specimen must be excluded when webEnv.production is true')
    }
}

const checkStyles = () => {
    const policy = tokenPolicy(fs.readFileSync(generatedCssPath, 'utf8'))
    /** @type {ReturnType<typeof scanStyleSource>} */
    const diagnostics = []
    /** @param {string} directory */
    const visit = directory => {
        for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
            const file = path.join(directory, entry.name)
            if (entry.isDirectory()) visit(file)
            else if (/\.(?:css|ts)$/.test(entry.name) && !entry.name.endsWith('.spec.ts')) {
                diagnostics.push(
                    ...scanStyleSource({
                        file: path.relative(projectRoot, file).split(path.sep).join('/'),
                        source: fs.readFileSync(file, 'utf8'),
                        policy,
                    }),
                )
            }
        }
    }
    visit(path.join(projectRoot, 'src'))
    reportStyleDiagnostics(diagnostics, message => console.error(message))
}

if (require.main === module) {
    const command = process.argv[2]
    try {
        if (command === 'generate') writeGenerated()
        else if (command === 'watch') watchGenerated()
        else if (command === 'check') {
            if (process.argv[3]) throw new Error('Usage: node tools/design-tokens.cjs check')
            checkGenerated()
            checkRawColorUsage()
            checkStyles()
        } else {
            throw new Error('Usage: node tools/design-tokens.cjs <generate|watch|check>')
        }
    } catch (error) {
        console.error(red(error instanceof Error ? error.message : String(error)))
        process.exitCode = 1
    }
}

module.exports = {
    checkGenerated,
    contrastRatio,
    flatten,
    generate,
    getPath,
    normalizeLineEndings,
    resolveValue,
}
