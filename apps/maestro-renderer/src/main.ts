import { rendererErrors } from './app/core/logging/logging-error-handler'
import { enableProdMode } from '@angular/core'
import { bootstrapApplication } from '@angular/platform-browser'
import { AppComponent } from './app/app.component'
import { appConfig } from './app/app.config'
import { webEnv } from './environments/environment'
import { createRendererLogger } from './app/core/logging/logger'

const log = createRendererLogger('bootstrap')

window.addEventListener('error', event => log.error('renderer.exception', event.error))
window.addEventListener('unhandledrejection', event => log.error('renderer.rejection', event.reason))

if (webEnv.production) {
    enableProdMode()
}

async function start() {
    if (window.diagnostics) {
        const { DiagnosticsComponent, viewerConfig } = await import('./app/diagnostics/diagnostics.component')
        return bootstrapApplication(DiagnosticsComponent, viewerConfig)
    }
    // Start the main renderer with its entry module. IPC subscriptions must be ready
    // for progress at DOMContentLoaded. Only Diagnostics needs a separate lazy entry.
    return bootstrapApplication(AppComponent, appConfig)
}
void rendererErrors.start(start())
