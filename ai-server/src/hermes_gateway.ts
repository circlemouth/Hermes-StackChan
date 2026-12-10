import { spawn } from 'child_process'
import { randomUUID } from 'crypto'
import WebSocket from 'ws'
import type {
    HermesClientOptions,
    HermesImageAttachment,
    HermesPromptStreamEvent,
    HermesTurnOptions,
} from './hermes'

const DEFAULT_RPC_TIMEOUT_MS = 30_000
const DEFAULT_ATTACH_TIMEOUT_MS = 15_000
const DEFAULT_TURN_TIMEOUT_MS = 600_000
const MAX_ATTACH_STDOUT_BYTES = 256 * 1024
const GATEWAY_SUBPROTOCOL = 'hermes-gateway-v1'
const LOCAL_GATEWAY_HOSTS = new Set(['127.0.0.1', 'localhost', '::1'])
const SESSION_NOT_FOUND_REASONS = new Set([
    'not_found',
    'session_not_found',
    'archived',
    'session_archived',
    'expired',
    'session_expired',
    'unknown_session',
])
const SAFE_REASON_RE = /^[a-z0-9_.-]{1,64}$/i

export type GatewayAttachInfo = {
    state: string
    url: string
    protocols: string[]
}

export type GatewayAttachProvider = (options: {
    profile?: string
    signal: AbortSignal
    timeoutMs: number
}) => Promise<GatewayAttachInfo>

export type GatewayWsClientConfig = HermesClientOptions & {
    attachProvider?: GatewayAttachProvider
    profile?: string
    model?: string
    provider?: string
    reasoning?: string
    cwd?: string
    voiceTurn?: boolean
    rpcTimeoutMs?: number
    attachTimeoutMs?: number
}

class GatewayRpcError extends Error {
    constructor(
        message: string,
        readonly code?: number,
        readonly reason?: string,
    ) {
        super(message)
        this.name = 'GatewayRpcError'
    }
}

type PendingRpc = {
    resolve: (value: unknown) => void
    reject: (reason?: unknown) => void
}

type GatewayEventEnvelope = {
    type: string
    session_id?: string
    admission_id?: string
    seq?: number
    replay_epoch?: string | number
    authority_epoch?: number
    execution_generation?: number
    turn_id?: string
    segment?: number
    offset?: number
    text?: string
    payload?: Record<string, unknown>
    raw: Record<string, unknown>
}

function isRecord(value: unknown): value is Record<string, unknown> {
    return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function asError(value: unknown): Error {
    return value instanceof Error ? value : new Error('Hermes gateway operation failed')
}

function isTruthyEnv(value: string | undefined): boolean {
    return value !== undefined && /^(1|true|yes|on)$/i.test(value.trim())
}

function optionalEnv(name: string): string | undefined {
    const value = process.env[name]?.trim()
    return value ? value : undefined
}

function parseToolsetsEnv(raw: string | undefined): string[] | undefined {
    if (!raw) return undefined
    const items = raw.split(',').map((item) => item.trim()).filter(Boolean)
    return items.length > 0 ? items : undefined
}

function turnTimeout(): number {
    const value = Number(process.env.HERMES_TURN_TIMEOUT_MS ?? DEFAULT_TURN_TIMEOUT_MS)
    return Number.isSafeInteger(value) && value > 0 && value <= 3_600_000 ? value : DEFAULT_TURN_TIMEOUT_MS
}

function resolveHermesCliPath(): string {
    return optionalEnv('HERMES_CLI_PATH')
        ?? optionalEnv('HERMES_CLI')
        ?? optionalEnv('HERMES_BIN')
        ?? 'hermes'
}

function imageExtFromMime(mimeType: string): string {
    const normalized = mimeType.trim().toLowerCase()
    if (normalized === 'image/jpeg') return 'jpg'
    if (normalized === 'image/png') return 'png'
    if (normalized === 'image/webp') return 'webp'
    if (normalized === 'image/gif') return 'gif'
    throw new Error('Unsupported Hermes image attachment MIME type')
}

export function isLocalGatewayUrl(rawUrl: string): boolean {
    try {
        const parsed = new URL(rawUrl)
        const host = parsed.hostname.replace(/^\[|\]$/g, '').toLowerCase()
        return LOCAL_GATEWAY_HOSTS.has(host)
    } catch {
        return false
    }
}

export function validateGatewayAttachInfo(info: unknown): GatewayAttachInfo {
    if (!isRecord(info) || info['state'] !== 'ready') {
        throw new Error('Hermes gateway is not ready')
    }
    if (typeof info['url'] !== 'string' || !info['url']) {
        throw new Error('Hermes gateway attach returned invalid endpoint')
    }
    let parsed: URL
    try {
        parsed = new URL(info['url'])
    } catch {
        throw new Error('Hermes gateway attach returned invalid endpoint')
    }
    if (parsed.protocol !== 'ws:' && parsed.protocol !== 'wss:') {
        throw new Error('Hermes gateway endpoint must use ws or wss')
    }
    if (parsed.username || parsed.password) {
        throw new Error('Hermes gateway endpoint must not contain userinfo')
    }
    if (parsed.search || parsed.hash) {
        throw new Error('Hermes gateway endpoint must not contain query parameters')
    }
    if (parsed.pathname !== '/api/ws') {
        throw new Error('Hermes gateway endpoint must use /api/ws')
    }
    if (isTruthyEnv(process.env.STACKCHAN_LOCAL_ONLY) && !isLocalGatewayUrl(info['url'])) {
        throw new Error('STACKCHAN_LOCAL_ONLY=true requires loopback Hermes gateway endpoint')
    }

    const protocols = info['protocols']
    if (!Array.isArray(protocols) || protocols.length < 2 || !protocols.every((p) => typeof p === 'string' && p.length > 0)) {
        throw new Error('Hermes gateway attach returned invalid protocols')
    }
    if (!protocols.includes(GATEWAY_SUBPROTOCOL)) {
        throw new Error('Hermes gateway attach missing hermes-gateway-v1 protocol')
    }
    const hasTicketProtocol = protocols.some((p) => p !== GATEWAY_SUBPROTOCOL && p.trim().length > 0)
    if (!hasTicketProtocol) {
        throw new Error('Hermes gateway attach missing ticket protocol')
    }

    return {
        state: 'ready',
        url: info['url'],
        protocols: [...protocols],
    }
}

export async function defaultGatewayAttachProvider(options: {
    profile?: string
    signal: AbortSignal
    timeoutMs: number
}): Promise<GatewayAttachInfo> {
    if (options.signal.aborted) {
        throw new Error('Hermes gateway attach cancelled')
    }
    const cli = resolveHermesCliPath()
    const args = ['gateway', 'attach', '--json']
    if (options.profile) {
        args.push('--profile', options.profile)
    }

    return await new Promise<GatewayAttachInfo>((resolve, reject) => {
        const child = spawn(cli, args, {
            shell: false,
            stdio: ['ignore', 'pipe', 'pipe'],
        })
        let settled = false
        let stdoutBytes = 0
        const chunks: Buffer[] = []
        let killTimer: ReturnType<typeof setTimeout> | undefined

        const terminateChild = () => {
            if (child.exitCode === null && child.signalCode === null) {
                try { child.kill('SIGTERM') } catch { /* ignore */ }
                killTimer = setTimeout(() => {
                    if (child.exitCode === null && child.signalCode === null) {
                        try { child.kill('SIGKILL') } catch { /* ignore */ }
                    }
                }, 250)
            }
        }

        const cleanup = () => {
            clearTimeout(timer)
            clearTimeout(killTimer)
            options.signal.removeEventListener('abort', onAbort)
        }

        const fail = (error: Error) => {
            if (settled) return
            settled = true
            terminateChild()
            cleanup()
            reject(error)
        }

        const onAbort = () => fail(new Error('Hermes gateway attach cancelled'))
        options.signal.addEventListener('abort', onAbort, { once: true })
        const timer = setTimeout(() => fail(new Error('Hermes gateway attach timed out')), options.timeoutMs)

        // Never log or expose CLI stderr.
        child.stderr.on('data', () => undefined)
        child.stdout.on('data', (chunk: Buffer) => {
            stdoutBytes += chunk.length
            if (stdoutBytes > MAX_ATTACH_STDOUT_BYTES) {
                fail(new Error('Hermes gateway attach output exceeded limit'))
                return
            }
            chunks.push(chunk)
        })
        child.on('error', () => fail(new Error('Hermes gateway attach failed to spawn CLI')))
        child.on('close', (code) => {
            if (settled) return
            if (code !== 0) {
                fail(new Error('Hermes gateway attach exited with error'))
                return
            }
            const raw = Buffer.concat(chunks).toString('utf8').trim()
            try {
                const parsed = JSON.parse(raw) as unknown
                const validated = validateGatewayAttachInfo(parsed)
                settled = true
                cleanup()
                resolve(validated)
            } catch (error) {
                fail(error instanceof Error ? error : new Error('Hermes gateway attach returned malformed JSON'))
            }
        })
    })
}

class GatewayOperationScope {
    readonly controller = new AbortController()
    readonly deadline: number
    private timer?: ReturnType<typeof setTimeout>
    private readonly externalAbort?: () => void
    private readonly externalSignal?: AbortSignal

    constructor(
        options: { signal?: AbortSignal; deadline?: number },
        timeoutMs: number,
        private readonly timeoutMessage: string,
    ) {
        if (options.deadline !== undefined && !Number.isFinite(options.deadline)) {
            throw new Error('Invalid Hermes deadline')
        }
        this.deadline = Math.min(Date.now() + timeoutMs, options.deadline ?? Infinity)
        this.externalSignal = options.signal
        if (options.signal) {
            this.externalAbort = () => this.abort(new Error('Hermes prompt cancelled'))
            options.signal.addEventListener('abort', this.externalAbort, { once: true })
        }
        if (options.signal?.aborted) {
            this.externalAbort?.()
        } else if (this.deadline <= Date.now()) {
            this.abort(new Error(timeoutMessage))
        } else {
            const expire = () => {
                const remaining = this.deadline - Date.now()
                if (remaining > 0) this.timer = setTimeout(expire, remaining)
                else this.abort(this.deadlineError)
            }
            this.timer = setTimeout(expire, this.deadline - Date.now())
        }
    }

    get signal(): AbortSignal { return this.controller.signal }
    get error(): Error { return asError(this.signal.reason) }
    get deadlineError(): Error { return new Error(this.timeoutMessage) }
    remainingMs(): number { return Math.max(0, this.deadline - Date.now()) }

    abort(error: Error): void {
        if (!this.signal.aborted) {
            this.controller.abort(Date.now() >= this.deadline ? this.deadlineError : error)
        }
    }

    check(): void {
        if (!this.signal.aborted && Date.now() >= this.deadline) {
            this.abort(this.deadlineError)
        }
        if (this.signal.aborted) throw this.error
    }

    async wait<T>(task: Promise<T>): Promise<T> {
        this.check()
        return await new Promise<T>((resolve, reject) => {
            const onAbort = () => {
                cleanup()
                reject(this.error)
            }
            const cleanup = () => this.signal.removeEventListener('abort', onAbort)
            this.signal.addEventListener('abort', onAbort, { once: true })
            task.then(
                (value) => {
                    cleanup()
                    try { this.check(); resolve(value) } catch (err) { reject(err) }
                },
                (err) => {
                    cleanup()
                    reject(err)
                },
            )
            if (this.signal.aborted) onAbort()
        })
    }

    dispose(): void {
        clearTimeout(this.timer)
        if (this.externalAbort) {
            this.externalSignal?.removeEventListener('abort', this.externalAbort)
        }
    }
}

function extractRpcError(error: unknown): GatewayRpcError {
    const code = isRecord(error) && typeof error['code'] === 'number' && Number.isSafeInteger(error['code'])
        ? error['code']
        : undefined
    let reason: string | undefined
    if (isRecord(error) && isRecord(error['data']) && typeof error['data']['reason'] === 'string') {
        const candidate = error['data']['reason'].trim()
        if (SAFE_REASON_RE.test(candidate)) reason = candidate
    }
    const suffix = code !== undefined ? ` (code=${code})` : ''
    return new GatewayRpcError(`Hermes gateway RPC request failed${suffix}`, code, reason)
}

function parseGatewayEvent(value: Record<string, unknown>): GatewayEventEnvelope | null {
    const body = value['method'] === 'event' ? value['params'] : value
    if (!isRecord(body) || typeof body['type'] !== 'string' || !body['type']) return null
    const payload = isRecord(body['payload']) ? body['payload'] : undefined

    const readStr = (key: string): string | undefined => {
        if (typeof body[key] === 'string') return body[key] as string
        if (payload && typeof payload[key] === 'string') return payload[key] as string
        return undefined
    }
    const readNum = (key: string): number | undefined => {
        if (typeof body[key] === 'number' && Number.isFinite(body[key])) return body[key] as number
        if (payload && typeof payload[key] === 'number' && Number.isFinite(payload[key])) return payload[key] as number
        return undefined
    }

    const readReplayEpoch = (): string | number | undefined => {
        const direct = body['replay_epoch']
        if (typeof direct === 'string' && direct) return direct
        if (typeof direct === 'number' && Number.isFinite(direct)) return direct
        const nested = payload?.['replay_epoch']
        if (typeof nested === 'string' && nested) return nested
        if (typeof nested === 'number' && Number.isFinite(nested)) return nested
        return undefined
    }

    return {
        type: body['type'],
        session_id: readStr('session_id'),
        admission_id: typeof body['admission_id'] === 'string'
            ? body['admission_id']
            : (payload && typeof payload['admission_id'] === 'string' ? payload['admission_id'] : undefined),
        seq: readNum('seq'),
        replay_epoch: readReplayEpoch(),
        authority_epoch: readNum('authority_epoch'),
        execution_generation: readNum('execution_generation'),
        turn_id: readStr('turn_id'),
        segment: readNum('segment'),
        offset: readNum('offset'),
        text: readStr('text'),
        payload,
        raw: body,
    }
}

type ActiveGatewayTurn = {
    scope: GatewayOperationScope
    sessionId?: string
    submissionId: string
    admissionId?: string
    executionGeneration?: number
    cancel: (error: Error) => void
}

export class GatewayWsHermesClient {
    private readonly attachProvider: GatewayAttachProvider
    private readonly rpcTimeoutMs: number
    private readonly attachTimeoutMs: number
    private readonly options: GatewayWsClientConfig

    private socket?: WebSocket
    private socketReady = false
    private sessionReadyOnSocket = false
    private connectTask?: Promise<void>
    private nextRpcId = 1
    private readonly pendingRpc = new Map<number, PendingRpc>()
    private readonly eventListeners = new Set<(event: GatewayEventEnvelope) => void>()
    private readonly disconnectListeners = new Set<(error: Error) => void>()

    private sessionId?: string
    private pendingCreateRequestId?: string
    private executionGeneration = 0
    private authorityEpoch?: number
    private replayEpoch?: string | number
    private lastSequence = 0

    private activeTurn?: ActiveGatewayTurn
    private disposed = false

    constructor(config: GatewayWsClientConfig = {}) {
        this.options = config
        this.attachProvider = config.attachProvider ?? defaultGatewayAttachProvider
        this.rpcTimeoutMs = config.rpcTimeoutMs ?? DEFAULT_RPC_TIMEOUT_MS
        this.attachTimeoutMs = config.attachTimeoutMs ?? DEFAULT_ATTACH_TIMEOUT_MS
    }

    supportsAttachments(): boolean {
        return true
    }

    getSessionId(): string | undefined {
        return this.sessionId
    }

    getExecutionGeneration(): number {
        return this.executionGeneration
    }

    private resolvedProfile(): string | undefined {
        return this.options.profile ?? optionalEnv('HERMES_GATEWAY_PROFILE')
    }

    private resolvedVoiceTurn(): boolean {
        if (this.options.voiceTurn !== undefined) return this.options.voiceTurn
        return isTruthyEnv(process.env.HERMES_GATEWAY_VOICE_TURN)
    }

    private updateExecutionGeneration(candidate: unknown): void {
        if (typeof candidate === 'number' && Number.isSafeInteger(candidate) && candidate > this.executionGeneration) {
            this.executionGeneration = candidate
        }
    }

    private updateSnapshotState(snapshot: Record<string, unknown>): void {
        if (typeof snapshot['session_id'] === 'string' && snapshot['session_id']) {
            this.sessionId = snapshot['session_id']
        }
        this.updateExecutionGeneration(snapshot['execution_generation'])
        if (typeof snapshot['authority_epoch'] === 'number' && Number.isSafeInteger(snapshot['authority_epoch'])) {
            this.authorityEpoch = snapshot['authority_epoch']
        }
        if ((typeof snapshot['replay_epoch'] === 'string' && snapshot['replay_epoch'])
            || (typeof snapshot['replay_epoch'] === 'number' && Number.isSafeInteger(snapshot['replay_epoch']))) {
            this.replayEpoch = snapshot['replay_epoch']
        }
        if (typeof snapshot['last_sequence'] === 'number' && Number.isSafeInteger(snapshot['last_sequence']) && snapshot['last_sequence'] > this.lastSequence) {
            this.lastSequence = snapshot['last_sequence']
        }
    }

    async submitPrompt(prompt: string, options: HermesTurnOptions = {}): Promise<string> {
        let text = ''
        for await (const event of this.streamPrompt(prompt, options)) {
            if (event.type === 'delta') text += event.text
            else if (event.type === 'complete' && event.text !== undefined) text = event.text
        }
        return text
    }

    async *streamPrompt(prompt: string, options: HermesTurnOptions = {}): AsyncGenerator<HermesPromptStreamEvent> {
        if (this.disposed) throw new Error('Hermes client disposed')
        if (this.activeTurn) throw new Error('Hermes turn already active')

        const timeoutMs = turnTimeout()
        const scope = new GatewayOperationScope(options, timeoutMs, `Hermes prompt timed out after ${timeoutMs}ms`)
        const submissionId = randomUUID()
        const queue: HermesPromptStreamEvent[] = []
        let done = false
        let failure: Error | undefined
        let wake: (() => void) | undefined
        let admissionReady = false
        const preAckBuffer: GatewayEventEnvelope[] = []
        const segmentOffsets = new Map<string, number>()
        let replayRecoveryInFlight: Promise<void> | undefined

        const notify = () => {
            wake?.()
            wake = undefined
        }

        const fail = (error: Error) => {
            if (failure || done) return
            if (!scope.signal.aborted && Date.now() >= scope.deadline) error = scope.deadlineError
            done = true
            failure = error
            queue.length = 0
            scope.abort(error)
            notify()
        }

        const turn: ActiveGatewayTurn = {
            scope,
            submissionId,
            cancel: fail,
        }
        this.activeTurn = turn

        const onScopeAbort = () => fail(scope.error)
        scope.signal.addEventListener('abort', onScopeAbort, { once: true })

        const applyCompletePayload = (payload: Record<string, unknown> | undefined, fallbackText: string | undefined) => {
            const status = typeof payload?.['status'] === 'string' ? payload['status'] : undefined
            const outcome = typeof payload?.['outcome'] === 'string' ? payload['outcome'] : undefined
            const errorSurface = payload?.['error_surface']
            const failureReason = typeof payload?.['failure_reason'] === 'string' ? payload['failure_reason'] : undefined

            const isTerminalFailure =
                status === 'error'
                || status === 'interrupted'
                || status === 'cancelled'
                || outcome === 'failed'
                || outcome === 'cancelled'
                || outcome === 'interrupted'
                || outcome === 'error'
                || Boolean(errorSurface)

            if (isTerminalFailure) {
                const msg = status === 'interrupted' || status === 'cancelled' || outcome === 'interrupted' || outcome === 'cancelled'
                    ? 'Hermes turn interrupted'
                    : 'Hermes turn failed'
                fail(new Error(msg))
                return
            }

            if (failureReason === 'disk_full') {
                console.warn('[hermes_gateway] session history persistence warning: disk_full')
            }

            const finalText = typeof payload?.['text'] === 'string' ? payload['text'] : fallbackText
            queue.push({ type: 'complete', text: finalText })
            done = true
            notify()
        }

        const applyEvent = (event: GatewayEventEnvelope) => {
            if (done) return
            if (event.session_id && turn.sessionId && event.session_id !== turn.sessionId) return
            if (event.authority_epoch !== undefined && this.authorityEpoch !== undefined && event.authority_epoch < this.authorityEpoch) {
                return
            }
            if (event.execution_generation !== undefined) {
                if (event.execution_generation < this.executionGeneration) return
                this.updateExecutionGeneration(event.execution_generation)
            }
            if (event.replay_epoch !== undefined) {
                this.replayEpoch = event.replay_epoch
            }
            if (event.seq !== undefined && event.seq > this.lastSequence) {
                this.lastSequence = event.seq
            }

            if (event.type === 'session.replay_gap') {
                if (!replayRecoveryInFlight && turn.sessionId) {
                    replayRecoveryInFlight = this.recoverReplayGap(turn, scope, applyEvent, applyCompletePayload)
                        .catch((err) => fail(asError(err)))
                        .finally(() => { replayRecoveryInFlight = undefined })
                }
                return
            }

            if (!admissionReady) {
                if (event.session_id === turn.sessionId) {
                    preAckBuffer.push(event)
                }
                return
            }

            if (turn.admissionId && event.admission_id && event.admission_id !== turn.admissionId) {
                return
            }

            if (event.type === 'message.delta') {
                const rawText = event.text
                if (typeof rawText !== 'string') return
                const seg = event.segment ?? 0
                const key = `${event.turn_id ?? ''}:${seg}`
                const applied = segmentOffsets.get(key) ?? 0
                let emitText = rawText
                if (event.offset !== undefined) {
                    const end = event.offset + rawText.length
                    if (end <= applied) return
                    if (event.offset < applied) {
                        emitText = rawText.slice(applied - event.offset)
                    }
                    segmentOffsets.set(key, end)
                } else {
                    segmentOffsets.set(key, applied + rawText.length)
                }
                if (emitText.length > 0) {
                    queue.push({
                        type: 'delta',
                        text: emitText,
                        turnId: event.turn_id,
                        segment: seg,
                        offset: event.offset,
                    })
                    notify()
                }
                return
            }

            if (event.type === 'message.interim') {
                queue.push({
                    type: 'interim',
                    turnId: event.turn_id,
                    segment: event.segment,
                    text: event.text,
                })
                notify()
                return
            }

            if (event.type === 'tool.start' || event.type === 'tool.complete') {
                const toolName = typeof event.payload?.['tool'] === 'string'
                    ? event.payload['tool']
                    : (typeof event.payload?.['name'] === 'string'
                        ? event.payload['name']
                        : (typeof event.raw['name'] === 'string' ? event.raw['name'] : undefined))
                queue.push({
                    type: 'tool',
                    phase: event.type === 'tool.start' ? 'start' : 'complete',
                    name: toolName,
                })
                notify()
                return
            }

            if (event.type === 'message.complete') {
                applyCompletePayload(event.payload, event.text)
            }
        }

        let disconnectRecoveryInFlight = false
        const onDisconnect = (error: Error) => {
            if (done) return
            if (!turn.sessionId) {
                fail(error)
                return
            }
            if (disconnectRecoveryInFlight) return
            disconnectRecoveryInFlight = true
            void this.recoverAfterDisconnect(turn, prompt, options.attachments, scope, applyEvent, applyCompletePayload)
                .then((recovered) => {
                    if (!recovered && !done) fail(error)
                })
                .catch((err) => fail(asError(err)))
                .finally(() => { disconnectRecoveryInFlight = false })
        }

        const flushPreAckBuffer = () => {
            admissionReady = true
            const buffered = preAckBuffer.splice(0)
            for (const ev of buffered) {
                if (done) break
                applyEvent(ev)
            }
        }

        try {
            scope.check()
            await this.ensureConnected(scope)
            scope.check()
            const sessionId = await this.ensureSession(scope)
            turn.sessionId = sessionId
            scope.check()

            const stagedAttachments = await this.stageAttachments(sessionId, options.attachments, scope)
            scope.check()

            this.eventListeners.add(applyEvent)
            this.disconnectListeners.add(onDisconnect)

            const submitResult = await this.submitPromptWithRecovery(
                sessionId,
                prompt,
                submissionId,
                stagedAttachments,
                scope,
            )
            scope.check()

            if (isRecord(submitResult) && submitResult['voice_stopped'] === true) {
                queue.push({ type: 'complete', text: '' })
                done = true
            } else if (isRecord(submitResult)) {
                if (typeof submitResult['admission_id'] === 'string' && submitResult['admission_id']) {
                    turn.admissionId = submitResult['admission_id']
                }
                this.updateExecutionGeneration(submitResult['execution_generation'])
                turn.executionGeneration = this.executionGeneration

                const status = typeof submitResult['status'] === 'string' ? submitResult['status'] : undefined
                if (status === 'terminal') {
                    const resultPayload = isRecord(submitResult['result']) ? submitResult['result'] : submitResult
                    const text = typeof resultPayload['text'] === 'string' ? resultPayload['text'] : undefined
                    admissionReady = true
                    applyCompletePayload(resultPayload, text)
                } else {
                    flushPreAckBuffer()
                }
            } else {
                flushPreAckBuffer()
            }

            while (!done || queue.length > 0) {
                if (failure) throw failure
                if (queue.length > 0) {
                    yield queue.shift() as HermesPromptStreamEvent
                    continue
                }
                await new Promise<void>((resolve) => { wake = resolve })
            }
            if (failure) throw failure
        } catch (error) {
            if (!done) fail(asError(error))
            throw failure ?? asError(error)
        } finally {
            scope.signal.removeEventListener('abort', onScopeAbort)
            this.eventListeners.delete(applyEvent)
            this.disconnectListeners.delete(onDisconnect)
            scope.dispose()
            if (this.activeTurn === turn) this.activeTurn = undefined
        }
    }

    async interrupt(): Promise<void> {
        const turn = this.activeTurn
        const sessionId = turn?.sessionId ?? this.sessionId
        const profile = this.resolvedProfile()

        if (turn) {
            if (sessionId && this.socket && this.socket.readyState === WebSocket.OPEN) {
                if (turn.admissionId) {
                    this.sendBestEffortRpc('prompt.cancel', {
                        session_id: sessionId,
                        admission_id: turn.admissionId,
                        ...(profile ? { profile } : {}),
                    })
                } else {
                    this.sendBestEffortRpc('session.interrupt', {
                        session_id: sessionId,
                        execution_generation: turn.executionGeneration ?? this.executionGeneration,
                        ...(profile ? { profile } : {}),
                    })
                }
            }
            turn.cancel(new Error('Hermes prompt interrupted'))
            return
        }

        if (sessionId && this.socket && this.socket.readyState === WebSocket.OPEN) {
            this.sendBestEffortRpc('session.interrupt', {
                session_id: sessionId,
                execution_generation: this.executionGeneration,
                ...(profile ? { profile } : {}),
            })
        }
    }

    async dispose(): Promise<void> {
        if (this.disposed) return
        this.disposed = true
        const error = new Error('Hermes client disposed')
        this.activeTurn?.cancel(error)
        this.activeTurn = undefined
        this.closeSocket(error)
        this.sessionId = undefined
        this.pendingCreateRequestId = undefined
        this.sessionReadyOnSocket = false
    }

    private async stageAttachments(
        sessionId: string,
        attachments: HermesImageAttachment[] | undefined,
        scope: GatewayOperationScope,
    ): Promise<Array<{ path: string; mime: string }>> {
        if (!attachments || attachments.length === 0) return []
        const profile = this.resolvedProfile()
        const staged: Array<{ path: string; mime: string }> = []
        for (const attachment of attachments) {
            scope.check()
            const ext = imageExtFromMime(attachment.mimeType)
            const result = await this.request('image.attach_bytes', {
                session_id: sessionId,
                data: attachment.data,
                ext,
                ...(profile ? { profile } : {}),
            }, scope)
            scope.check()
            if (!isRecord(result) || typeof result['path'] !== 'string' || !result['path']) {
                throw new Error('Hermes image.attach_bytes returned no path')
            }
            const mime = typeof result['mime'] === 'string' && result['mime']
                ? result['mime']
                : (typeof result['mime_type'] === 'string' && result['mime_type']
                    ? result['mime_type']
                    : attachment.mimeType)
            staged.push({ path: result['path'], mime })
        }
        return staged
    }

    private async submitPromptWithRecovery(
        sessionId: string,
        prompt: string,
        submissionId: string,
        stagedAttachments: Array<{ path: string; mime: string }>,
        scope: GatewayOperationScope,
    ): Promise<unknown> {
        const profile = this.resolvedProfile()
        const voiceTurn = this.resolvedVoiceTurn()
        const params: Record<string, unknown> = {
            session_id: sessionId,
            text: prompt,
            submission_id: submissionId,
            ...(voiceTurn ? { voice_turn: true } : {}),
            ...(stagedAttachments.length > 0 ? { attachments: stagedAttachments } : {}),
            ...(this.options.finite ? { finite: true } : {}),
            ...(profile ? { profile } : {}),
        }

        try {
            return await this.request('prompt.submit', params, scope)
        } catch (error) {
            // If socket disconnected before ACK and turn is still alive, reconnect and re-check with same submission_id.
            if (scope.signal.aborted || this.disposed || error instanceof GatewayRpcError) {
                throw error
            }
            if (this.socketReady) throw error
            await this.ensureConnected(scope)
            scope.check()
            await this.ensureSession(scope)
            scope.check()
            return await this.request('prompt.submit', params, scope)
        }
    }

    private async recoverReplayGap(
        turn: ActiveGatewayTurn,
        scope: GatewayOperationScope,
        applyEvent: (event: GatewayEventEnvelope) => void,
        applyCompletePayload: (payload: Record<string, unknown> | undefined, fallbackText: string | undefined) => void,
    ): Promise<void> {
        if (!turn.sessionId) return
        const profile = this.resolvedProfile()
        const sinceResult = await this.request('session.events.since', {
            session_id: turn.sessionId,
            last_sequence: this.lastSequence,
            ...(this.replayEpoch !== undefined ? { replay_epoch: this.replayEpoch } : {}),
            ...(profile ? { profile } : {}),
        }, scope)
        scope.check()

        if (isRecord(sinceResult)) {
            if ((typeof sinceResult['replay_epoch'] === 'string' && sinceResult['replay_epoch'])
                || (typeof sinceResult['replay_epoch'] === 'number' && Number.isSafeInteger(sinceResult['replay_epoch']))) {
                this.replayEpoch = sinceResult['replay_epoch']
            }
            if (Array.isArray(sinceResult['events'])) {
                for (const rawEv of sinceResult['events']) {
                    if (!isRecord(rawEv)) continue
                    const parsed = parseGatewayEvent(rawEv)
                    if (parsed && parsed.type !== 'session.replay_gap') {
                        applyEvent(parsed)
                    }
                }
            }
            if (sinceResult['snapshot_required'] === true && turn.admissionId) {
                await this.checkPromptReceipt(turn.sessionId, turn.admissionId, scope, applyCompletePayload)
            }
        }
    }

    private async recoverAfterDisconnect(
        turn: ActiveGatewayTurn,
        prompt: string,
        _attachments: HermesImageAttachment[] | undefined,
        scope: GatewayOperationScope,
        applyEvent: (event: GatewayEventEnvelope) => void,
        applyCompletePayload: (payload: Record<string, unknown> | undefined, fallbackText: string | undefined) => void,
    ): Promise<boolean> {
        if (scope.signal.aborted || this.disposed || !turn.sessionId) return false
        await this.ensureConnected(scope)
        scope.check()
        await this.ensureSession(scope)
        scope.check()

        if (turn.admissionId) {
            const settled = await this.checkPromptReceipt(turn.sessionId, turn.admissionId, scope, applyCompletePayload)
            if (settled) return true
            await this.recoverReplayGap(turn, scope, applyEvent, applyCompletePayload)
            return true
        }

        // If we had no admissionId yet, submitPromptWithRecovery handles re-submitting with the same submissionId.
        void prompt
        return false
    }

    private async checkPromptReceipt(
        sessionId: string,
        admissionId: string,
        scope: GatewayOperationScope,
        applyCompletePayload: (payload: Record<string, unknown> | undefined, fallbackText: string | undefined) => void,
    ): Promise<boolean> {
        const profile = this.resolvedProfile()
        const receipt = await this.request('prompt.receipt', {
            session_id: sessionId,
            admission_id: admissionId,
            include_result: true,
            ...(profile ? { profile } : {}),
        }, scope)
        scope.check()
        if (!isRecord(receipt)) return false
        const status = typeof receipt['status'] === 'string' ? receipt['status'] : undefined
        if (status === 'terminal') {
            const resultPayload = isRecord(receipt['result']) ? receipt['result'] : receipt
            const text = typeof resultPayload['text'] === 'string' ? resultPayload['text'] : undefined
            applyCompletePayload(resultPayload, text)
            return true
        }
        if (status === 'unknown') {
            throw new Error('Hermes prompt admission state unknown after reconnect')
        }
        return false
    }

    private async ensureConnected(scope: GatewayOperationScope): Promise<void> {
        if (this.disposed) throw new Error('Hermes client disposed')
        if (this.socketReady && this.socket?.readyState === WebSocket.OPEN) return
        if (this.connectTask) {
            await scope.wait(this.connectTask)
            return
        }
        const task = this.connectSocket(scope)
        this.connectTask = task
        try {
            await scope.wait(task)
        } finally {
            if (this.connectTask === task) this.connectTask = undefined
        }
    }

    private async connectSocket(scope: GatewayOperationScope): Promise<void> {
        scope.check()
        const profile = this.resolvedProfile()
        const attachTimeout = Math.min(this.attachTimeoutMs, Math.max(100, scope.remainingMs()))
        const attachInfo = validateGatewayAttachInfo(await scope.wait(this.attachProvider({
            profile,
            signal: scope.signal,
            timeoutMs: attachTimeout,
        })))
        scope.check()

        const socket = new WebSocket(attachInfo.url, attachInfo.protocols)
        this.socket = socket
        this.socketReady = false
        this.sessionReadyOnSocket = false

        let readyResolve: ((event: GatewayEventEnvelope) => void) | undefined
        let readyReject: ((error: Error) => void) | undefined
        const readyPromise = new Promise<GatewayEventEnvelope>((resolve, reject) => {
            readyResolve = resolve
            readyReject = reject
        })

        await scope.wait(new Promise<void>((resolve, reject) => {
            let opened = false
            const onOpen = () => {
                if (this.socket !== socket) {
                    socket.terminate()
                    reject(new Error('Hermes gateway connection superseded'))
                    return
                }
                if (socket.protocol !== GATEWAY_SUBPROTOCOL) {
                    const err = new Error('Hermes gateway subprotocol mismatch')
                    this.closeSocket(err)
                    reject(err)
                    return
                }
                opened = true
                resolve()
            }
            const onMessage = (data: WebSocket.RawData) => {
                if (this.socket !== socket) return
                for (const line of data.toString('utf8').split(/\r?\n/)) {
                    if (!line.trim()) continue
                    this.handleIncomingLine(line, (readyEvent) => {
                        readyResolve?.(readyEvent)
                        readyResolve = undefined
                        readyReject = undefined
                    })
                }
            }
            const onError = () => {
                const err = new Error('Hermes gateway WebSocket failed')
                if (!opened) reject(err)
                readyReject?.(err)
                readyResolve = undefined
                readyReject = undefined
                if (this.socket === socket) this.closeSocket(err)
            }
            const onClose = (code: number) => {
                const err = new Error(`Hermes gateway WebSocket closed code=${code}`)
                if (!opened) reject(err)
                readyReject?.(err)
                readyResolve = undefined
                readyReject = undefined
                if (this.socket === socket) this.closeSocket(err)
            }

            socket.once('open', onOpen)
            socket.on('message', onMessage)
            socket.on('error', onError)
            socket.on('close', onClose)
        }))

        scope.check()
        const readyTimeoutMs = Math.min(this.rpcTimeoutMs, Math.max(100, scope.remainingMs()))
        const readyScope = new GatewayOperationScope(
            { signal: scope.signal, deadline: Math.min(scope.deadline, Date.now() + readyTimeoutMs) },
            readyTimeoutMs,
            'Hermes gateway.ready timed out',
        )
        let readyEvent: GatewayEventEnvelope
        try {
            readyEvent = await readyScope.wait(readyPromise)
        } catch (error) {
            this.closeSocket(asError(error))
            throw error
        } finally {
            readyScope.dispose()
        }

        const payload = readyEvent.payload ?? readyEvent.raw
        const hasSessionAuthority =
            payload['session_authority'] === true
            || (Array.isArray(payload['capabilities']) && payload['capabilities'].includes('session-authority-v1'))
        if (!hasSessionAuthority) {
            const err = new Error('Hermes gateway does not support session authority')
            this.closeSocket(err)
            throw err
        }
        if (typeof payload['authority_epoch'] === 'number' && Number.isSafeInteger(payload['authority_epoch'])) {
            this.authorityEpoch = payload['authority_epoch']
        }

        this.socketReady = true

        // Always negotiate explicit attachment contract on every new connection.
        try {
            await this.request('runtime.describe', {}, scope)
        } catch (error) {
            this.closeSocket(asError(error))
            throw error
        }
    }

    private async ensureSession(scope: GatewayOperationScope): Promise<string> {
        if (this.disposed) throw new Error('Hermes client disposed')
        if (this.sessionId && this.sessionReadyOnSocket) return this.sessionId

        const profile = this.resolvedProfile()
        if (this.sessionId) {
            try {
                const resumed = await this.request('session.resume', {
                    session_id: this.sessionId,
                    omit_messages: true,
                    ...(profile ? { profile } : {}),
                }, scope)
                if (!isRecord(resumed) || typeof resumed['session_id'] !== 'string' || !resumed['session_id']) {
                    throw new Error('Hermes session.resume returned no session_id')
                }
                this.updateSnapshotState(resumed)
                this.sessionReadyOnSocket = true
                return this.sessionId
            } catch (error) {
                if (error instanceof GatewayRpcError && error.reason && SESSION_NOT_FOUND_REASONS.has(error.reason)) {
                    this.sessionId = undefined
                    this.lastSequence = 0
                    this.replayEpoch = undefined
                } else {
                    throw error
                }
            }
        }

        const requestId = this.pendingCreateRequestId ?? randomUUID()
        this.pendingCreateRequestId = requestId
        const toolsets = this.options.toolsets !== undefined
            ? (this.options.toolsets.length > 0 ? this.options.toolsets : undefined)
            : parseToolsetsEnv(process.env.HERMES_GATEWAY_TOOLSETS)
        const model = this.options.model ?? optionalEnv('HERMES_GATEWAY_MODEL')
        const provider = this.options.provider ?? optionalEnv('HERMES_GATEWAY_PROVIDER')
        const reasoning = this.options.reasoning ?? optionalEnv('HERMES_GATEWAY_REASONING')
        const cwd = this.options.cwd ?? optionalEnv('HERMES_GATEWAY_CWD')

        const params: Record<string, unknown> = {
            request_id: requestId,
            source: this.options.source ?? 'cli',
            title: this.options.title ?? 'StackChan',
            ...(this.options.hidden !== undefined ? { hidden: this.options.hidden } : {}),
            ...(profile ? { profile } : {}),
            ...(model ? { model } : {}),
            ...(provider ? { provider } : {}),
            ...(reasoning ? { reasoning } : {}),
            ...(cwd ? { cwd } : {}),
            ...(toolsets ? { toolsets } : {}),
        }

        const created = await this.request('session.create', params, scope)
        if (!isRecord(created) || typeof created['session_id'] !== 'string' || !created['session_id']) {
            throw new Error('Hermes session.create returned no session_id')
        }
        this.pendingCreateRequestId = undefined
        this.updateSnapshotState(created)
        this.sessionReadyOnSocket = true
        return this.sessionId as string
    }

    private async request(
        method: string,
        params: Record<string, unknown>,
        parentScope: GatewayOperationScope,
    ): Promise<unknown> {
        const timeoutMs = Math.min(this.rpcTimeoutMs, Math.max(1, parentScope.remainingMs()))
        const scope = new GatewayOperationScope(
            { signal: parentScope.signal, deadline: Math.min(parentScope.deadline, Date.now() + timeoutMs) },
            timeoutMs,
            `Hermes gateway RPC ${method} timed out`,
        )
        let id: number | undefined
        try {
            scope.check()
            const socket = this.socket
            if (!socket || socket.readyState !== WebSocket.OPEN) {
                throw new Error('Hermes gateway WebSocket is not connected')
            }
            id = this.nextRpcId++
            const response = new Promise<unknown>((resolve, reject) => {
                this.pendingRpc.set(id as number, { resolve, reject })
            })
            const waitTask = scope.wait(response)
            const line = JSON.stringify({ jsonrpc: '2.0', id, method, params })
            socket.send(`${line}\n`, (err) => {
                if (err) {
                    this.pendingRpc.get(id as number)?.reject(new Error('Hermes gateway WebSocket send failed'))
                }
            })
            return await waitTask
        } finally {
            if (id !== undefined) this.pendingRpc.delete(id)
            scope.dispose()
        }
    }

    private sendBestEffortRpc(method: string, params: Record<string, unknown>): void {
        const socket = this.socket
        if (!socket || socket.readyState !== WebSocket.OPEN) return
        const id = this.nextRpcId++
        try {
            socket.send(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`)
        } catch {
            // Best-effort cancellation only.
        }
    }

    private handleIncomingLine(line: string, onReady: (event: GatewayEventEnvelope) => void): void {
        let parsed: unknown
        try {
            parsed = JSON.parse(line)
        } catch {
            this.closeSocket(new Error('Malformed Hermes gateway message'))
            return
        }
        if (!isRecord(parsed) || (parsed['jsonrpc'] !== undefined && parsed['jsonrpc'] !== '2.0')) {
            this.closeSocket(new Error('Malformed Hermes gateway message'))
            return
        }

        const hasId = Object.hasOwn(parsed, 'id')
        const hasMethod = Object.hasOwn(parsed, 'method')

        // Server -> Client JSON-RPC request (e.g. approval.request, clarify.request).
        // Safely reject without auto-approval and without dropping the connection.
        if (hasId && hasMethod) {
            const id = parsed['id']
            if (typeof id === 'string' || typeof id === 'number') {
                const socket = this.socket
                if (socket && socket.readyState === WebSocket.OPEN) {
                    const reply = JSON.stringify({
                        jsonrpc: '2.0',
                        id,
                        error: {
                            code: -32601,
                            message: 'Interactive server request unsupported on voice bridge',
                        },
                    })
                    try { socket.send(`${reply}\n`) } catch { /* ignore */ }
                }
            }
            return
        }

        if (hasId) {
            const id = parsed['id']
            const hasResult = Object.hasOwn(parsed, 'result')
            const hasError = Object.hasOwn(parsed, 'error')
            if (typeof id !== 'number' || !Number.isSafeInteger(id) || hasResult === hasError) {
                this.closeSocket(new Error('Malformed Hermes gateway RPC response'))
                return
            }
            const pending = this.pendingRpc.get(id)
            if (!pending) return
            this.pendingRpc.delete(id)
            if (hasError) pending.reject(extractRpcError(parsed['error']))
            else pending.resolve(parsed['result'])
            return
        }

        if (hasMethod && parsed['method'] !== 'event') {
            return
        }

        const event = parseGatewayEvent(parsed)
        if (!event) return
        if (event.type === 'gateway.ready') {
            onReady(event)
            return
        }
        for (const listener of [...this.eventListeners]) {
            listener(event)
        }
    }

    private closeSocket(error: Error): void {
        const socket = this.socket
        this.socket = undefined
        this.socketReady = false
        this.sessionReadyOnSocket = false
        for (const pending of this.pendingRpc.values()) {
            pending.reject(error)
        }
        this.pendingRpc.clear()
        if (socket && socket.readyState !== WebSocket.CLOSED) {
            try { socket.terminate() } catch { /* ignore */ }
        }
        for (const listener of [...this.disconnectListeners]) {
            listener(error)
        }
    }
}
