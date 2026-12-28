import { TestBed } from '@angular/core/testing'
import { fromPartial } from '@total-typescript/shoehorn'
import { WebAudioPlayer } from './audio-player.service'

class FakeAudio extends EventTarget {
    currentTime = 0
    duration = 180
    src = ''
    volume = 1
    seeking = false
    paused = false
    error: MediaError | null = null

    pause = jest.fn()
    play = jest.fn(() => Promise.resolve())
}

const deferred = () => {
    let reject!: (reason?: unknown) => void
    const promise = new Promise<void>((_, rejectPromise) => {
        reject = rejectPromise
    })

    return { promise, reject }
}

describe(WebAudioPlayer.name, () => {
    let audio: FakeAudio
    let player: WebAudioPlayer

    beforeEach(() => {
        audio = new FakeAudio()
        jest.spyOn(globalThis, 'Audio').mockImplementation(() => fromPartial(audio))

        TestBed.configureTestingModule({})
        player = TestBed.inject(WebAudioPlayer)
    })

    afterEach(() => {
        jest.restoreAllMocks()
    })

    it('tracks loading from playback events without treating stalled as waiting', () => {
        const warn = jest.spyOn(console, 'warn').mockImplementation()
        player.playSource('https://example.com/preview.mp3')
        audio.dispatchEvent(new Event('play'))
        audio.dispatchEvent(new Event('waiting'))
        expect(player.isLoading()).toBe(true)

        audio.dispatchEvent(new Event('playing'))
        expect(player.isLoading()).toBe(false)

        audio.dispatchEvent(new Event('stalled'))
        expect(player.isLoading()).toBe(false)

        audio.seeking = true
        audio.dispatchEvent(new Event('waiting'))
        audio.seeking = false
        audio.dispatchEvent(new Event('playing'))
        audio.paused = true
        audio.dispatchEvent(new Event('waiting'))
        audio.paused = false
        audio.dispatchEvent(new Event('playing'))
        expect(warn).not.toHaveBeenCalled()
        audio.dispatchEvent(new Event('waiting'))
        audio.dispatchEvent(new Event('waiting'))
        expect(warn).toHaveBeenCalledTimes(1)
        expect(warn).toHaveBeenCalledWith('[audio-player] audio.interrupted', {
            playbackId: expect.any(String),
        })
        expect(player.isLoading()).toBe(true)

        player.pause()
        expect(player.isLoading()).toBe(false)

        player.play()
        audio.dispatchEvent(new Event('error'))
        expect(player.isLoading()).toBe(false)
    })

    it('records a media failure code without logging the source', () => {
        const warn = jest.spyOn(console, 'warn').mockImplementation()
        player.playSource('https://example.com/preview.mp3')
        audio.error = fromPartial<MediaError>({ code: 2, MEDIA_ERR_NETWORK: 2 })
        audio.dispatchEvent(new Event('error'))
        expect(warn).toHaveBeenCalledWith('[audio-player] audio.media.failed', {
            errorCode: 2,
            playbackId: expect.any(String),
        })
        audio.dispatchEvent(new Event('error'))
        player.play()
        audio.dispatchEvent(new Event('error'))
        expect(warn.mock.calls[0]?.[1]).toEqual(warn.mock.calls[1]?.[1])
        expect(warn.mock.calls[2]?.[1]).not.toEqual(warn.mock.calls[1]?.[1])
    })

    it('does not let an older rejected play request clear the current loading state', async () => {
        const firstPlay = deferred()
        const secondPlay = deferred()
        audio.play.mockReturnValueOnce(firstPlay.promise).mockReturnValueOnce(secondPlay.promise)

        player.playSource('https://example.com/first.mp3')
        player.playSource('https://example.com/second.mp3')

        firstPlay.reject(new Error('First request aborted'))
        await firstPlay.promise.catch(() => undefined)
        expect(player.isLoading()).toBe(true)

        secondPlay.reject(new Error('Second request failed'))
        await secondPlay.promise.catch(() => undefined)
        expect(player.isLoading()).toBe(false)
    })
})
