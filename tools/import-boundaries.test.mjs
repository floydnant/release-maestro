import assert from 'node:assert/strict'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { beforeAll, test } from '@jest/globals'
import { createProjectGraphAsync } from '@nx/devkit'
import { ESLint } from 'eslint'

const workspaceRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const eslint = new ESLint({
    cwd: workspaceRoot,
    overrideConfig: {
        languageOptions: {
            // lintText replaces the source at existing paths. CI's immutable programs read disk instead.
            parserOptions: { disallowAutomaticSingleRunInference: true },
        },
    },
})
const rendererFile = 'apps/maestro-renderer/src/app/app.component.ts'
const mainFile = 'apps/maestro-electron/src/app/di.ts'
const sharedFile = 'libs/maestro-core/src/ipc/typed-ipc.ts'
const boundaryRules = new Set([
    '@nx/enforce-module-boundaries',
    '@typescript-eslint/no-restricted-imports',
    'no-restricted-syntax',
])

beforeAll(async () => {
    await createProjectGraphAsync()
})

/**
 * @param {string} filePath
 * @param {string} code
 */
const lintImports = async (filePath, code) => {
    const results = await eslint.lintText(code, { filePath: resolve(workspaceRoot, filePath) })
    assert.ok(results.length > 0, 'The fixture must be linted')
    const messages = results.flatMap(result => result.messages)
    assert.deepEqual(
        messages.filter(message => message.fatal),
        [],
        'The fixture must parse',
    )
    return messages.filter(message => message.ruleId !== null && boundaryRules.has(message.ruleId))
}

test.each([
    [rendererFile, "import { diContainer } from '../../../maestro-electron/src/app/di'"],
    [
        rendererFile,
        "import type { DatabaseClient } from '../../../maestro-electron/src/app/database/database.client'",
    ],
    [rendererFile, "const main = import('../../../maestro-electron/src/app/di')"],
    [rendererFile, 'const main = import(`../../../maestro-electron/src/app/di`)'],
    [rendererFile, "import main = require('../../../maestro-electron/src/app/di')"],
    [rendererFile, 'const main = import(`./shared/../../../../maestro-electron/src/app/di`)'],
    [rendererFile, 'const main = import(`apps/maestro-electron/src/app/di`)'],
    [rendererFile, "type Main = typeof import('../../../maestro-electron/src/app/di')"],
    [mainFile, 'const button = import(`@spartan-ng/helm/button`)'],
    [mainFile, "import { AppComponent } from '../../../maestro-renderer/src/app/app.component'"],
    [mainFile, 'const app = require(`../../../maestro-renderer/src/app/app.component`)'],
    [sharedFile, "import { diContainer } from '../../../../apps/maestro-electron/src/app/di'"],
    [sharedFile, "import { AppComponent } from '../../../../apps/maestro-renderer/src/app/app.component'"],
    [rendererFile, "import plugin from '../../../../libs/eslint-plugin-design-system/src/index.cjs'"],
    [sharedFile, "import { ipcMain } from 'electron'"],
    [sharedFile, "import { app } from 'electron/main'"],
    [sharedFile, "import { readFile } from 'node:fs/promises'"],
    [sharedFile, "import { readFile } from 'fs/promises'"],
    [sharedFile, "export const load = () => import('node:fs/promises')"],
    [sharedFile, "export const load = () => import('fs/promises')"],
    [sharedFile, "export const load = () => import('electron')"],
    [sharedFile, "export const load = () => import('electron/main')"],
    [sharedFile, 'export const load = () => import(`node:fs/promises`)'],
    [sharedFile, 'const electron = require(`electron`)'],
    [sharedFile, 'const fs = import(`node:${moduleName}`)'],
    [sharedFile, 'const electron = require(`electron/${entry}`)'],
    [sharedFile, "const fs = require('node:fs')"],
    [sharedFile, "const fs = require('fs')"],
    [sharedFile, "const electron = require('electron')"],
])('rejects a forbidden import in %s: %s', async (filePath, code) => {
    const messages = await lintImports(filePath, code)
    assert.ok(messages.length > 0, `Expected a process boundary error for ${code}`)
    assert.ok(
        messages.every(message => message.severity === 2),
        'Boundary violations must fail lint',
    )
})

test.each([
    [rendererFile, "import { LibraryIpcChannel } from '@release-maestro/core'"],
    [mainFile, "import { LibraryIpcChannel } from '@release-maestro/core'"],
    [rendererFile, "import { HlmButton } from '@spartan-ng/helm/button'"],
    [sharedFile, "import type { IpcMainEvent } from 'electron'"],
    [sharedFile, "import type { Stats } from 'node:fs'"],
    [sharedFile, "import { normalize } from './util/path'"],
    [sharedFile, "import { values } from './constants'"],
    [sharedFile, 'export const load = () => import(`zod`)'],
    [mainFile, "import { readFile } from 'node:fs/promises'"],
    [sharedFile, "export const load = () => import('zod')"],
    [sharedFile, "const schema = require('zod')"],
])('allows a supported import in %s: %s', async (filePath, code) => {
    assert.deepEqual(await lintImports(filePath, code), [])
})
