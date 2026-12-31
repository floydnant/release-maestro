import { Injectable, signal } from '@angular/core'
import { Subject } from 'rxjs'
import { createRendererLogger } from '../logging/logger'

const log = createRendererLogger('audio-player')

@Injectable({ providedIn: 'root' })
export class WebAudioPlayer {
    private audioElem: HTMLAudioElement
    private pendingSeekPercent = 0
    // A renderer reload can keep the same Electron session. The object guards stale
    // promises even in an insecure web context without a UUID generator.
    private attempt?: { id: string | null }

    private constructor() {
        this.audioElem = new Audio()

        this.audioElem.addEventListener('pause', () => this.isPlaying.set(false))
        this.audioElem.addEventListener('play', () => this.isPlaying.set(true))
        this.audioElem.addEventListener('playing', () => this.isLoading.set(false))
        this.audioElem.addEventListener('waiting', () => {
            if (this.isPlaying() && !this.isLoading() && !this.audioElem.seeking && !this.audioElem.paused)
                log.warn('audio.interrupted', { playbackId: this.attempt?.id ?? null })
            this.isLoading.set(true)
        })
        this.audioElem.addEventListener('timeupdate', () => this.playerTime.set(this.audioElem.currentTime))
        this.audioElem.addEventListener('durationchange', () => this.updateDuration())
        this.audioElem.addEventListener('loadedmetadata', () => {
            this.updateDuration()
            this.seekTo(this.pendingSeekPercent)
        })
        this.audioElem.addEventListener('ended', () => {
            this.pause()
            this.ended$.next()
        })
        this.audioElem.addEventListener('error', () => {
            this.isLoading.set(false)
            const mediaError = this.audioElem.error
            if (!mediaError || mediaError.code === mediaError.MEDIA_ERR_ABORTED) return
            log.warn(
                'audio.media.failed',
                {
                    errorCode: mediaError.code,
                    playbackId: this.attempt?.id ?? null,
                },
                mediaError.message || undefined,
            )
        })
    }

    ended$ = new Subject<void>()
    isPlaying = signal(false)
    isLoading = signal(false)
    currentUrl = signal<string | null>(null)
    playerTime = signal(0)
    duration = signal(0)

    setVolume(volume: number) {
        this.audioElem.volume = volume
    }

    seekTo(timePercent: number) {
        if (!Number.isFinite(this.audioElem.duration) || this.audioElem.duration <= 0) return

        const newTime = this.audioElem.duration * Math.min(Math.max(timePercent, 0), 1)
        this.audioElem.currentTime = newTime

        this.playerTime.set(this.audioElem.currentTime)
    }
    seekBy(seconds: number) {
        if (!Number.isFinite(this.audioElem.duration) || this.audioElem.duration <= 0) return

        const newTime = Math.min(Math.max(this.audioElem.currentTime + seconds, 0), this.audioElem.duration)
        this.audioElem.currentTime = newTime
        this.playerTime.set(newTime)
    }

    playSource(url: string, seekPercent = 0) {
        log.debug('audio.source.selected')

        this.audioElem.pause()
        this.audioElem.currentTime = 0
        this.audioElem.src = url

        this.currentUrl.set(url)
        this.playerTime.set(0)
        this.duration.set(0)
        this.pendingSeekPercent = Math.min(Math.max(seekPercent, 0), 1)
        this.play()
    }

    play() {
        if (!this.audioElem.src) return

        const attempt = { id: globalThis.crypto.randomUUID?.() ?? null }
        this.attempt = attempt
        this.isLoading.set(true)
        this.audioElem.play().catch(err => {
            if (attempt !== this.attempt) return
            this.isLoading.set(false)
            log.error('audio.play.failed', err, { playbackId: attempt.id })
        })

        this.playerTime.set(this.audioElem.currentTime)
    }

    pause() {
        if (this.audioElem) {
            this.attempt = undefined
            this.audioElem.pause()
            this.isLoading.set(false)
        }
    }

    togglePlay() {
        if (this.isPlaying()) {
            this.pause()
        } else {
            this.play()
        }
    }

    private updateDuration() {
        const duration = this.audioElem.duration
        this.duration.set(Number.isFinite(duration) && duration > 0 ? duration : 0)
    }
}
