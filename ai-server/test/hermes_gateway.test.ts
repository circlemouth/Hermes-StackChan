import assert from 'node:assert/strict'
import test from 'node:test'
import { WebSocketServer, type WebSocket } from 'ws'
import {
    GatewayWsHermesClient,
    validateGatewayAttachInfo,
    type GatewayAttachProvider,
} from '../src/hermes_gateway.js'
import type { HermesPromptStreamEvent } from '../src/hermes.js'

async function withMockGatewayServer(
    handler: (ws: WebSocket, reqUrl: string) => void,
    options: { acceptSubprotocol?: string | false } = {},
): Promise<{ url: string; close: () => Promise<void> }> {
    const wss = new WebSocketServer({
        host: '127.0.0.1',
        port: 0,
        path: '/api/ws',
        handleProtocols: (protocols) => {
            if (options.acceptSubprotocol === false) return false
            if (options.acceptSubprotocol) return options.acceptSubprotocol
            return protocols.has('hermes-gateway-v1') ? 'hermes-gateway-v1' : false
        },
    })
    await new Promise<void>((resolve) => wss.once('listening', resolve))
    wss.on('connection', (ws, req) => handler(ws, req.url ?? ''))
    const addr = wss.address()
    assert.ok(addr && typeof addr !== 'string')
    const url = `ws://127.0.0.1:${addr.port}/api/ws`
    return {
        url,
        close: async () => {
            for (const client of wss.clients) client.terminate()
            await new Promise<void>((resolve) => wss.close(() => resolve()))
        },
    }
}

function makeAttachProvider(url: string, ticket = 'hermes-gateway-ticket.secret-ticket-value'): GatewayAttachProvider {
    return async () => ({
        state: 'ready',
        url,
        protocols: ['hermes-gateway-v1', ticket],
    })
}

function sendJson(ws: WebSocket, msg: Record<string, unknown>): void {
    ws.send(`${JSON.stringify(msg)}\n`)
}

test('validateGatewayAttachInfo enforces endpoint, loopback, and protocol rules without leaking secrets', () => {
    const prev = process.env.STACKCHAN_LOCAL_ONLY
    try {
        process.env.STACKCHAN_LOCAL_ONLY = 'true'
        const okV4 = validateGatewayAttachInfo({
            state: 'ready',
            url: 'ws://127.0.0.1:45777/api/ws',
            protocols: ['hermes-gateway-v1', 'hermes-gateway-ticket.abc'],
        })
        assert.equal(okV4.url, 'ws://127.0.0.1:45777/api/ws')

        const okV6 = validateGatewayAttachInfo({
            state: 'ready',
            url: 'ws://[::1]:45777/api/ws',
            protocols: ['hermes-gateway-v1', 'hermes-gateway-ticket.abc'],
        })
        assert.equal(okV6.url, 'ws://[::1]:45777/api/ws')

        assert.throws(() => validateGatewayAttachInfo({
            state: 'ready',
            url: 'ws://192.168.1.50:45777/api/ws',
            protocols: ['hermes-gateway-v1', 'hermes-gateway-ticket.abc'],
        }), /loopback/i)

        assert.throws(() => validateGatewayAttachInfo({
            state: 'ready',
            url: 'ws://user:pass@127.0.0.1:45777/api/ws',
            protocols: ['hermes-gateway-v1', 'hermes-gateway-ticket.abc'],
        }), /userinfo/i)

        assert.throws(() => validateGatewayAttachInfo({
            state: 'ready',
            url: 'ws://127.0.0.1:45777/api/ws?token=leak',
            protocols: ['hermes-gateway-v1', 'hermes-gateway-ticket.abc'],
        }), /query/i)

        assert.throws(() => validateGatewayAttachInfo({
            state: 'ready',
            url: 'ws://127.0.0.1:45777/other',
            protocols: ['hermes-gateway-v1', 'hermes-gateway-ticket.abc'],
        }), /\/api\/ws/)

        assert.throws(() => validateGatewayAttachInfo({
            state: 'ready',
            url: 'ws://127.0.0.1:45777/api/ws',
            protocols: ['hermes-gateway-v1'],
        }), /invalid protocols/i)
    } finally {
        if (prev === undefined) delete process.env.STACKCHAN_LOCAL_ONLY
        else process.env.STACKCHAN_LOCAL_ONLY = prev
    }
})

test('GatewayWsHermesClient handshakes, negotiates runtime.describe, maintains session, resumes after disconnect, and handles attachments explicitly', async () => {
    const rpcCalls: Array<{ method: string; params: Record<string, unknown> }> = []
    let connectionCount = 0

    const server = await withMockGatewayServer((ws) => {
        connectionCount += 1
        sendJson(ws, {
            jsonrpc: '2.0',
            method: 'event',
            params: {
                type: 'gateway.ready',
                payload: { session_authority: true, authority_epoch: 10 },
            },
        })

        ws.on('message', (raw) => {
            const msg = JSON.parse(raw.toString('utf8')) as { id: number; method: string; params: Record<string, unknown> }
            rpcCalls.push({ method: msg.method, params: msg.params })

            if (msg.method === 'runtime.describe') {
                sendJson(ws, { jsonrpc: '2.0', id: msg.id, result: { explicit_attachments_client: true } })
                return
            }
            if (msg.method === 'session.create') {
                sendJson(ws, {
                    jsonrpc: '2.0',
                    id: msg.id,
                    result: {
                        session_id: 'sess-canon-1',
                        stored_session_id: 'stored-ignore-me',
                        execution_generation: 1,
                        authority_epoch: 10,
                        replay_epoch: 1,
                        last_sequence: 0,
                    },
                })
                return
            }
            if (msg.method === 'session.resume') {
                sendJson(ws, {
                    jsonrpc: '2.0',
                    id: msg.id,
                    result: {
                        session_id: 'sess-canon-1',
                        execution_generation: 2,
                        authority_epoch: 10,
                        replay_epoch: 1,
                        last_sequence: 2,
                    },
                })
                return
            }
            if (msg.method === 'image.attach_bytes') {
                sendJson(ws, {
                    jsonrpc: '2.0',
                    id: msg.id,
                    result: { path: '/tmp/staged-1.jpg', mime: 'image/jpeg' },
                })
                return
            }
            if (msg.method === 'prompt.submit') {
                const admissionId = `adm-${rpcCalls.length}`
                // Send an event BEFORE ACK to verify pre-ACK buffering.
                sendJson(ws, {
                    jsonrpc: '2.0',
                    method: 'event',
                    params: {
                        type: 'message.delta',
                        session_id: 'sess-canon-1',
                        admission_id: admissionId,
                        seq: rpcCalls.length,
                        turn_id: 'turn-1',
                        segment: 0,
                        offset: 0,
                        text: '😀こんにちは',
                    },
                })
                // Send overlapping duplicate delta with emoji UTF-16 offset.
                sendJson(ws, {
                    jsonrpc: '2.0',
                    method: 'event',
                    params: {
                        type: 'message.delta',
                        session_id: 'sess-canon-1',
                        admission_id: admissionId,
                        seq: rpcCalls.length + 1,
                        turn_id: 'turn-1',
                        segment: 0,
                        offset: 2,
                        text: 'こんにちは世界',
                    },
                })
                sendJson(ws, {
                    jsonrpc: '2.0',
                    id: msg.id,
                    result: { admission_id: admissionId, status: 'started', execution_generation: 2 },
                })
                setTimeout(() => {
                    sendJson(ws, {
                        jsonrpc: '2.0',
                        method: 'event',
                        params: {
                            type: 'message.complete',
                            session_id: 'sess-canon-1',
                            admission_id: admissionId,
                            payload: { status: 'completed', text: '😀こんにちは世界' },
                        },
                    })
                    if (connectionCount === 1) {
                        // Drop socket after turn 1 to force session.resume on turn 2.
                        setTimeout(() => ws.terminate(), 10)
                    }
                }, 15)
            }
        })
    })

    const client = new GatewayWsHermesClient({
        attachProvider: makeAttachProvider(server.url),
    })

    try {
        // Turn 1 with image attachment
        const events1: HermesPromptStreamEvent[] = []
        for await (const ev of client.streamPrompt('これ何？', {
            attachments: [{ data: Buffer.from([0xff, 0xd8, 0xff]).toString('base64'), mimeType: 'image/jpeg' }],
        })) {
            events1.push(ev)
        }
        const deltas1 = events1.filter((e) => e.type === 'delta').map((e) => e.text).join('')
        assert.equal(deltas1, '😀こんにちは世界')
        assert.equal(client.getSessionId(), 'sess-canon-1')

        // Wait for disconnect to register
        await new Promise((r) => setTimeout(r, 40))

        // Turn 2 without image attachment: must reconnect, call runtime.describe again, call session.resume, and omit attachments key.
        const reply2 = await client.submitPrompt('続きを教えて')
        assert.equal(reply2, '😀こんにちは世界')

        assert.equal(connectionCount, 2)
        assert.equal(rpcCalls.filter((c) => c.method === 'runtime.describe').length, 2)
        assert.equal(rpcCalls.filter((c) => c.method === 'session.create').length, 1)
        const resumeCall = rpcCalls.find((c) => c.method === 'session.resume')
        assert.ok(resumeCall)
        assert.equal(resumeCall.params['session_id'], 'sess-canon-1')
        assert.equal(resumeCall.params['omit_messages'], true)

        const submits = rpcCalls.filter((c) => c.method === 'prompt.submit')
        assert.equal(submits.length, 2)
        assert.deepEqual(submits[0].params['attachments'], [{ path: '/tmp/staged-1.jpg', mime: 'image/jpeg' }])
        assert.equal(Object.hasOwn(submits[1].params, 'attachments'), false)
    } finally {
        await client.dispose()
        await server.close()
    }
})

test('GatewayWsHermesClient rejects server->client requests safely without dropping connection and handles replay_gap, disk_full, and interrupt preserving session', async () => {
    const serverRepliesToRequests: Array<Record<string, unknown>> = []
    const receivedMethods: string[] = []

    const server = await withMockGatewayServer((ws) => {
        sendJson(ws, {
            jsonrpc: '2.0',
            method: 'event',
            params: { type: 'gateway.ready', payload: { capabilities: ['session-authority-v1'] } },
        })
        ws.on('message', (raw) => {
            const msg = JSON.parse(raw.toString('utf8')) as Record<string, unknown>
            if (typeof msg['id'] === 'string' && Object.hasOwn(msg, 'error')) {
                serverRepliesToRequests.push(msg)
                return
            }
            const id = msg['id'] as number
            const method = msg['method'] as string
            const params = (msg['params'] ?? {}) as Record<string, unknown>
            receivedMethods.push(method)

            if (method === 'runtime.describe') {
                sendJson(ws, { jsonrpc: '2.0', id, result: {} })
            } else if (method === 'session.create') {
                sendJson(ws, {
                    jsonrpc: '2.0',
                    id,
                    result: { session_id: 'sess-2', execution_generation: 3, replay_epoch: 2, last_sequence: 0 },
                })
            } else if (method === 'prompt.submit') {
                const text = String(params['text'] ?? '')
                if (text === 'voice-stop') {
                    sendJson(ws, { jsonrpc: '2.0', id, result: { voice_stopped: true } })
                    return
                }
                if (text === 'interrupt-me') {
                    sendJson(ws, { jsonrpc: '2.0', id, result: { admission_id: 'adm-int', status: 'started', execution_generation: 4 } })
                    return
                }
                sendJson(ws, { jsonrpc: '2.0', id, result: { admission_id: 'adm-gap', status: 'started', execution_generation: 4 } })
                // Send server -> client approval.request with string ID
                sendJson(ws, { jsonrpc: '2.0', id: 'srv-req-1', method: 'approval.request', params: { command: 'rm -rf' } })
                // Trigger replay_gap
                sendJson(ws, { jsonrpc: '2.0', method: 'event', params: { type: 'session.replay_gap', session_id: 'sess-2' } })
            } else if (method === 'session.events.since') {
                sendJson(ws, {
                    jsonrpc: '2.0',
                    id,
                    result: {
                        replay_epoch: 2,
                        events: [
                            { type: 'tool.start', session_id: 'sess-2', admission_id: 'adm-gap', seq: 5, payload: { tool: 'stackchan_take_photo' } },
                            { type: 'tool.complete', session_id: 'sess-2', admission_id: 'adm-gap', seq: 6, payload: { tool: 'stackchan_take_photo' } },
                            { type: 'message.complete', session_id: 'sess-2', admission_id: 'adm-gap', seq: 7, payload: { status: 'completed', failure_reason: 'disk_full', text: '回復した回答です。' } },
                        ],
                    },
                })
            } else if (method === 'prompt.cancel') {
                sendJson(ws, { jsonrpc: '2.0', id, result: { cancelled: true } })
            }
        })
    })

    const client = new GatewayWsHermesClient({ attachProvider: makeAttachProvider(server.url) })
    try {
        // 1. voice_stopped returns immediately with empty string
        assert.equal(await client.submitPrompt('voice-stop'), '')

        // 2. approval.request rejected safely, replay_gap recovered, disk_full treated as non-fatal warning
        const events: HermesPromptStreamEvent[] = []
        for await (const ev of client.streamPrompt('gap-test')) {
            events.push(ev)
        }
        assert.ok(events.some((e) => e.type === 'tool' && e.phase === 'start' && e.name === 'stackchan_take_photo'))
        assert.ok(events.some((e) => e.type === 'complete' && e.text === '回復した回答です。'))
        assert.equal(serverRepliesToRequests.length, 1)
        assert.equal(serverRepliesToRequests[0]['id'], 'srv-req-1')

        // 3. interrupt sends prompt.cancel and keeps session_id intact
        const pending = client.submitPrompt('interrupt-me')
        await new Promise((r) => setTimeout(r, 30))
        await client.interrupt()
        await assert.rejects(() => pending, /interrupted/i)
        await new Promise((r) => setTimeout(r, 20))
        assert.equal(client.getSessionId(), 'sess-2')
        assert.ok(receivedMethods.includes('prompt.cancel'))
    } finally {
        await client.dispose()
        await server.close()
    }
})

test('GatewayWsHermesClient refuses fallback on profile_mismatch and rejects error complete status', async () => {
    let conn = 0
    const server = await withMockGatewayServer((ws) => {
        conn += 1
        sendJson(ws, {
            jsonrpc: '2.0',
            method: 'event',
            params: { type: 'gateway.ready', payload: { session_authority: true } },
        })
        ws.on('message', (raw) => {
            const msg = JSON.parse(raw.toString('utf8')) as { id: number; method: string }
            if (msg.method === 'runtime.describe') {
                sendJson(ws, { jsonrpc: '2.0', id: msg.id, result: {} })
            } else if (msg.method === 'session.create') {
                sendJson(ws, { jsonrpc: '2.0', id: msg.id, result: { session_id: 'sess-pm', execution_generation: 1 } })
            } else if (msg.method === 'prompt.submit') {
                sendJson(ws, { jsonrpc: '2.0', id: msg.id, result: { admission_id: 'adm-err', status: 'started', execution_generation: 1 } })
                sendJson(ws, {
                    jsonrpc: '2.0',
                    method: 'event',
                    params: {
                        type: 'message.complete',
                        session_id: 'sess-pm',
                        admission_id: 'adm-err',
                        payload: { status: 'error', text: 'internal stack trace secret' },
                    },
                })
                if (conn === 1) setTimeout(() => ws.terminate(), 10)
            } else if (msg.method === 'session.resume') {
                sendJson(ws, {
                    jsonrpc: '2.0',
                    id: msg.id,
                    error: { code: -32000, message: 'profile mismatch', data: { reason: 'profile_mismatch' } },
                })
            }
        })
    })

    const client = new GatewayWsHermesClient({ attachProvider: makeAttachProvider(server.url) })
    try {
        await assert.rejects(() => client.submitPrompt('fail-turn'), /Hermes turn failed/)
        await new Promise((r) => setTimeout(r, 40))
        await assert.rejects(() => client.submitPrompt('after-mismatch'), /Hermes gateway RPC request failed/)
        // Session ID must remain unchanged (no silent fallback create)
        assert.equal(client.getSessionId(), 'sess-pm')
    } finally {
        await client.dispose()
        await server.close()
    }
})
