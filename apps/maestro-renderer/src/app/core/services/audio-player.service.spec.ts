import { TestBed } from '@angular/core/testing'
import { fromPartial } from '@total-typescript/shoehorn'
import { WebAudioPlayer } from './audio-player.service'

class FakeAudio extends EventTarget {
    currentTime = 0
    duration = 180
    src = ''
    volume = 1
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
    let originalAudioContext: PropertyDescriptor | undefined

    beforeEach(() => {
        audio = new FakeAudio()
        jest.spyOn(globalThis, 'Audio').mockImplementation(() => fromPartial(audio))

        originalAudioContext = Object.getOwnPropertyDescriptor(globalThis, 'AudioContext')
        Object.defineProperty(globalThis, 'AudioContext', {
            configurable: true,
            value: jest.fn(() => ({
                createGain: () => ({ gain: { value: 0 }, connect: jest.fn() }),
                createMediaElementSource: () => ({ connect: jest.fn() }),
                destination: {},
            })),
        })

        TestBed.configureTestingModule({})
        player = TestBed.inject(WebAudioPlayer)
    })

    afterEach(() => {
        jest.restoreAllMocks()
        if (originalAudioContext) {
            Object.defineProperty(globalThis, 'AudioContext', originalAudioContext)
        } else {
            Reflect.deleteProperty(globalThis, 'AudioContext')
        }
    })

    it('tracks loading from playback events without treating stalled as waiting', () => {
        player.playSource('https://example.com/preview.mp3')
        expect(player.isLoading()).toBe(true)

        audio.dispatchEvent(new Event('playing'))
        expect(player.isLoading()).toBe(false)

        audio.dispatchEvent(new Event('stalled'))
        expect(player.isLoading()).toBe(false)

        audio.dispatchEvent(new Event('waiting'))
        expect(player.isLoading()).toBe(true)

        player.pause()
        expect(player.isLoading()).toBe(false)

        player.play()
        audio.dispatchEvent(new Event('error'))
        expect(player.isLoading()).toBe(false)
    })

    it('records a media failure code without logging the source', () => {
        const warn = jest.spyOn(console, 'warn').mockImplementation()
        audio.error = fromPartial<MediaError>({ code: 2, MEDIA_ERR_NETWORK: 2 })
        audio.dispatchEvent(new Event('error'))
        expect(warn).toHaveBeenCalledWith('[audio-player] audio.media.failed', { errorCode: 2 })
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
