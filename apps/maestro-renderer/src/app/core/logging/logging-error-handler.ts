import type { ErrorHandler } from '@angular/core'
import { createRendererLogger } from './logger'

const angular = createRendererLogger('angular')
const bootstrap = createRendererLogger('bootstrap')

export class LoggingErrorHandler implements ErrorHandler {
    private starting = true
    private readonly pending = new Map<unknown, ReturnType<typeof setTimeout>>()

    handleError(error: unknown): void {
        if (!this.starting) return angular.error('angular.unhandled-error', error)
        // Angular forwards startup errors here before rejecting bootstrapApplication
        // with the same value. Give the rejection handler one turn to classify it.
        if (this.pending.has(error)) return
        this.pending.set(
            error,
            setTimeout(() => {
                this.pending.delete(error)
                angular.error('angular.unhandled-error', error)
            }, 0),
        )
    }

    async start(application: Promise<unknown>) {
        try {
            await application
        } catch (error) {
            clearTimeout(this.pending.get(error))
            this.pending.delete(error)
            bootstrap.error('renderer.bootstrap.failed', error)
        } finally {
            this.starting = false
        }
    }
}

export const rendererErrors = new LoggingErrorHandler()
