import { rendererErrors } from './app/core/logging/logging-error-handler'
import { enableProdMode } from '@angular/core'
import { bootstrapApplication } from '@angular/platform-browser'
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
    const [{ AppComponent }, { appConfig }] = await Promise.all([
        import('./app/app.component'),
        import('./app/app.config'),
    ])
    return bootstrapApplication(AppComponent, appConfig)
}
void rendererErrors.start(start())
