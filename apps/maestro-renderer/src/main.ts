import { rendererErrors } from './app/core/logging/logging-error-handler'
import { enableProdMode } from '@angular/core'
import { bootstrapApplication } from '@angular/platform-browser'
import { AppComponent } from './app/app.component'
import { appConfig } from './app/app.config'
import { webEnv } from './environments/environment'
import { createRendererLogger } from './app/core/logging/logger'

const log = createRendererLogger('bootstrap')

window.addEventListener('error', event => log.error('renderer.exception', event.error ?? event.message))
window.addEventListener('unhandledrejection', event => log.error('renderer.rejection', event.reason))

if (webEnv.production) {
    enableProdMode()
}

void rendererErrors.start(bootstrapApplication(AppComponent, appConfig))
