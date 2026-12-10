import assert from 'node:assert/strict'
import test from 'node:test'
import type WebSocket from 'ws'
import {
    Session,
    shouldAutoCaptureCameraForPrompt,
    type SessionDeps,
} from '../src/session.js'
import type { HermesImageAttachment, HermesPromptStreamEvent, HermesTurnOptions } from '../src/hermes.js'

const VALID_JPEG = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46])

class FakeWs {
    readonly sent: Array<string | Buffer> = []
    onSend?: (data: string | Buffer) => void
    send(data: string | Buffer): void {
        this.sent.push(data)
        this.onSend?.(data)
    }
    jsonMessages(): Array<Record<string, unknown>> {
        return this.sent
            .filter((item): item is string => typeof item === 'string')
            .map((item) => JSON.parse(item) as Record<string, unknown>)
    }
}

function makeBaseDeps(overrides: Partial<SessionDeps> = {}): {
    ws: FakeWs
    spoken: string[]
    session: Session
} {
    const ws = new FakeWs()
    const spoken: string[] = []
    const session = new Session(ws as unknown as WebSocket, {
        registerDeviceSession: () => () => undefined,
        decodeOpusFrames: () => Buffer.alloc(320),
        transcribeWav: async () => 'こんにちは',
        synthesizeSanoText: async (text) => {
            spoken.push(text)
            return Buffer.from('RIFFxxxxWAVE')
        },
        encodeWavToOpusFrames: () => [],
        localVadConfig: { enabled: false, rmsThreshold: 0.02, startSpeechMs: 60, endSilenceMs: 650, minSpeechMs: 240, preRollMs: 360 },
        turnControlConfig: { silenceTimeoutMs: 1200, maxRecordingMs: 15000, minFramesForStt: 1, postTtsCooldownMs: 20 },
        bargeInConfig: { enabled: false, rmsThreshold: 0.75, startSpeechMs: 360, minSpeechMs: 420, ignoreTtsStartMs: 1800 },
        autoLedConfig: { enabled: false, manualHoldMs: 8000 },
        localTtsOutputConfig: { enabled: false, targetName: '', localVolume: 0.35, fallbackM5Volume: 62 },
        ...overrides,
    })
    return { ws, spoken, session }
}

function triggerVoiceTurn(session: Session): void {
    session.handleMessage(Buffer.from(JSON.stringify({ type: 'hello', version: 1, tts_provider: 'sanotts' })), false)
    session.handleMessage(Buffer.from(JSON.stringify({ type: 'listen', state: 'start', mode: 'manual' })), false)
    session.handleMessage(Buffer.from([1, 2, 3, 4]), true)
    session.handleMessage(Buffer.from(JSON.stringify({ type: 'listen', state: 'stop' })), false)
}

test('shouldAutoCaptureCameraForPrompt matches explicit visual requests and rejects negatives or vague verbs', () => {
    assert.equal(shouldAutoCaptureCameraForPrompt('これ何？'), true)
    assert.equal(shouldAutoCaptureCameraForPrompt('目の前を見て教えて'), true)
    assert.equal(shouldAutoCaptureCameraForPrompt('写真撮って確認して'), true)
    assert.equal(shouldAutoCaptureCameraForPrompt('What is this?'), true)

    assert.equal(shouldAutoCaptureCameraForPrompt('カメラ使わないでこれ何？'), false)
    assert.equal(shouldAutoCaptureCameraForPrompt('見ないで答えて'), false)
    assert.equal(shouldAutoCaptureCameraForPrompt('撮影しないでね'), false)
    assert.equal(shouldAutoCaptureCameraForPrompt("Don't look at this"), false)
    assert.equal(shouldAutoCaptureCameraForPrompt('no camera please, what is this?'), false)

    assert.equal(shouldAutoCaptureCameraForPrompt('確認して'), false)
    assert.equal(shouldAutoCaptureCameraForPrompt('読んで'), false)
    assert.equal(shouldAutoCaptureCameraForPrompt('どんな感じ？'), false)
})

test('Session auto-captures verified camera image, passes attachment to Hermes, and adds attached-image guidance', async () => {
    let receivedPrompt = ''
    let receivedAttachments: HermesImageAttachment[] | undefined
    const { ws, spoken, session } = makeBaseDeps({
        transcribeWav: async () => 'これ何？',
        hermes: {
            supportsAttachments: () => true,
            submitPrompt: async (prompt, options?: HermesTurnOptions) => {
                receivedPrompt = prompt
                receivedAttachments = options?.attachments
                return '青いマグカップです。'
            },
            interrupt: async () => undefined,
            dispose: async () => undefined,
        },
    })

    ws.onSend = (data) => {
        if (typeof data !== 'string') return
        const msg = JSON.parse(data) as Record<string, unknown>
        if (msg['type'] === 'mcp') {
            const payload = msg['payload'] as Record<string, unknown>
            const params = payload['params'] as Record<string, unknown>
            if (params['name'] === 'self.camera.capture_photo') {
                setImmediate(() => {
                    session.handleMessage(Buffer.from(JSON.stringify({
                        type: 'mcp',
                        payload: {
                            jsonrpc: '2.0',
                            id: payload['id'],
                            result: {
                                content: [{
                                    type: 'image',
                                    image: JSON.stringify({
                                        type: 'image',
                                        mimeType: 'image/jpeg',
                                        data: VALID_JPEG.toString('base64'),
                                    }),
                                }],
                            },
                        },
                    })), false)
                })
            }
        }
    }

    triggerVoiceTurn(session)
    await new Promise((r) => setTimeout(r, 80))

    assert.equal(receivedAttachments?.length, 1)
    assert.equal(receivedAttachments?.[0].mimeType, 'image/jpeg')
    assert.match(receivedPrompt, /添付されたStackChanカメラ画像/)
    assert.deepEqual(spoken, ['青いマグカップです。'])
    session.close()
})

test('Session injects capture-failed note when camera capture fails, and aborts without calling Hermes when turn is cancelled during capture', async () => {
    let failedPrompt = ''
    let failedAttachments: HermesImageAttachment[] | undefined
    const failedCase = makeBaseDeps({
        transcribeWav: async () => 'これ見て',
        hermes: {
            supportsAttachments: () => true,
            submitPrompt: async (prompt, options?: HermesTurnOptions) => {
                failedPrompt = prompt
                failedAttachments = options?.attachments
                return '見えないので教えてください。'
            },
            interrupt: async () => undefined,
            dispose: async () => undefined,
        },
    })
    failedCase.ws.onSend = (data) => {
        if (typeof data !== 'string') return
        const msg = JSON.parse(data) as Record<string, unknown>
        if (msg['type'] === 'mcp') {
            const payload = msg['payload'] as Record<string, unknown>
            setImmediate(() => {
                failedCase.session.handleMessage(Buffer.from(JSON.stringify({
                    type: 'mcp',
                    payload: { jsonrpc: '2.0', id: payload['id'], error: { message: 'camera unavailable' } },
                })), false)
            })
        }
    }
    triggerVoiceTurn(failedCase.session)
    await new Promise((r) => setTimeout(r, 60))
    assert.equal(failedAttachments, undefined)
    assert.match(failedPrompt, /カメラ撮影を試みましたが画像を取得できませんでした/)
    failedCase.session.close()

    let hermesCalled = false
    const cancelCase = makeBaseDeps({
        transcribeWav: async () => 'これ何？',
        hermes: {
            supportsAttachments: () => true,
            submitPrompt: async () => {
                hermesCalled = true
                return 'should not run'
            },
            interrupt: async () => undefined,
            dispose: async () => undefined,
        },
    })
    cancelCase.ws.onSend = (data) => {
        if (typeof data !== 'string') return
        const msg = JSON.parse(data) as Record<string, unknown>
        if (msg['type'] === 'mcp') {
            setImmediate(() => {
                cancelCase.session.handleMessage(Buffer.from(JSON.stringify({ type: 'abort' })), false)
            })
        }
    }
    triggerVoiceTurn(cancelCase.session)
    await new Promise((r) => setTimeout(r, 60))
    assert.equal(hermesCalled, false)
    cancelCase.session.close()
})

test('Session speaks both pre-tool interim speech and post-tool final answer without skipping segments', async () => {
    const { ws, spoken, session } = makeBaseDeps({
        transcribeWav: async () => '机の上を見て',
        hermes: {
            supportsAttachments: () => true,
            submitPrompt: async () => 'unused',
            streamPrompt: async function* (): AsyncGenerator<HermesPromptStreamEvent> {
                yield { type: 'delta', text: '確認します。', segment: 0, offset: 0 }
                yield { type: 'interim', segment: 0, text: '確認します。' }
                yield { type: 'tool', phase: 'start', name: 'mcp__stackchan_robot__stackchan_take_photo' }
                yield { type: 'tool', phase: 'complete', name: 'mcp__stackchan_robot__stackchan_take_photo' }
                yield { type: 'delta', text: '白いマグカップがあります。', segment: 1, offset: 0 }
                yield { type: 'complete', text: '白いマグカップがあります。' }
            },
            interrupt: async () => undefined,
            dispose: async () => undefined,
        },
    })

    triggerVoiceTurn(session)
    await new Promise((r) => setTimeout(r, 80))

    assert.deepEqual(spoken, ['確認します。', '白いマグカップがあります。'])
    const doubtfulCount = ws.jsonMessages().filter((m) => m['type'] === 'llm' && m['emotion'] === 'doubtful').length
    assert.ok(doubtfulCount >= 2)
    session.close()
})

test('Session serializes concurrent media robot tools per device', async () => {
    const { ws, session } = makeBaseDeps({
        hermes: {
            submitPrompt: async () => 'ok',
            interrupt: async () => undefined,
            dispose: async () => undefined,
        },
    })
    const dispatchedIds: Array<{ id: number; name: string }> = []
    ws.onSend = (data) => {
        if (typeof data !== 'string') return
        const msg = JSON.parse(data) as Record<string, unknown>
        if (msg['type'] === 'mcp') {
            const payload = msg['payload'] as Record<string, unknown>
            const params = payload['params'] as Record<string, unknown>
            dispatchedIds.push({ id: payload['id'] as number, name: params['name'] as string })
        }
    }

    const p1 = session.callRobotTool('self.camera.capture_photo', { quality: 75 })
    const p2 = session.callRobotTool('self.screen.preview_image_url', { url: 'http://127.0.0.1:8766/media/a.jpg' })
    await new Promise((r) => setTimeout(r, 20))
    assert.equal(dispatchedIds.length, 1)
    assert.equal(dispatchedIds[0].name, 'self.camera.capture_photo')

    session.handleMessage(Buffer.from(JSON.stringify({
        type: 'mcp',
        payload: { jsonrpc: '2.0', id: dispatchedIds[0].id, result: { ok: true } },
    })), false)
    await p1
    await new Promise((r) => setTimeout(r, 20))
    assert.equal(dispatchedIds.length, 2)
    assert.equal(dispatchedIds[1].name, 'self.screen.preview_image_url')

    session.handleMessage(Buffer.from(JSON.stringify({
        type: 'mcp',
        payload: { jsonrpc: '2.0', id: dispatchedIds[1].id, result: { ok: true } },
    })), false)
    await p2
    session.close()
})
