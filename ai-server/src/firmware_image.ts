export type FirmwareImageBlock = {
    type: 'image'
    mimeType: string
    data: string
}

export type VerifiedFirmwareImage = {
    mimeType: 'image/jpeg' | 'image/png' | 'image/webp' | 'image/gif'
    data: string
    byteLength: number
}

export const FIRMWARE_IMAGE_MAX_BYTES = 2 * 1024 * 1024

const ALLOWED_IMAGE_MIMES = new Set<VerifiedFirmwareImage['mimeType']>([
    'image/jpeg',
    'image/png',
    'image/webp',
    'image/gif',
])

function isRecord(value: unknown): value is Record<string, unknown> {
    return typeof value === 'object' && value !== null && !Array.isArray(value)
}

export function parseFirmwareImageBlock(value: unknown): FirmwareImageBlock | null {
    let parsed: unknown = value
    if (typeof value === 'string') {
        const trimmed = value.trim()
        if (!trimmed) return null
        try {
            parsed = JSON.parse(trimmed) as unknown
        } catch {
            return null
        }
    }
    if (!isRecord(parsed)) return null
    if (parsed['type'] !== 'image') return null
    if (typeof parsed['mimeType'] !== 'string' || typeof parsed['data'] !== 'string') return null
    return {
        type: 'image',
        mimeType: parsed['mimeType'],
        data: parsed['data'],
    }
}

function normalizeAllowedMime(mimeType: string): VerifiedFirmwareImage['mimeType'] | null {
    const normalized = mimeType.trim().toLowerCase() as VerifiedFirmwareImage['mimeType']
    return ALLOWED_IMAGE_MIMES.has(normalized) ? normalized : null
}

function decodeStrictBase64(raw: string): { normalized: string; buffer: Buffer } | null {
    const cleaned = raw.replace(/[\r\n\t ]+/g, '')
    if (!cleaned || cleaned.length % 4 !== 0) return null
    if (!/^[A-Za-z0-9+/]+={0,2}$/.test(cleaned)) return null
    // Rough upper bound before decoding to avoid huge allocations.
    const estimatedBytes = Math.floor((cleaned.length * 3) / 4) - (cleaned.endsWith('==') ? 2 : cleaned.endsWith('=') ? 1 : 0)
    if (estimatedBytes <= 0 || estimatedBytes > FIRMWARE_IMAGE_MAX_BYTES) return null

    const buffer = Buffer.from(cleaned, 'base64')
    if (buffer.length === 0 || buffer.length > FIRMWARE_IMAGE_MAX_BYTES) return null
    if (buffer.toString('base64') !== cleaned) return null
    return { normalized: cleaned, buffer }
}

function matchesMagicBytes(mimeType: VerifiedFirmwareImage['mimeType'], buffer: Buffer): boolean {
    if (mimeType === 'image/jpeg') {
        return buffer.length >= 3 && buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff
    }
    if (mimeType === 'image/png') {
        return buffer.length >= 8
            && buffer[0] === 0x89 && buffer[1] === 0x50 && buffer[2] === 0x4e && buffer[3] === 0x47
            && buffer[4] === 0x0d && buffer[5] === 0x0a && buffer[6] === 0x1a && buffer[7] === 0x0a
    }
    if (mimeType === 'image/gif') {
        if (buffer.length < 6) return false
        const header = buffer.subarray(0, 6).toString('ascii')
        return header === 'GIF87a' || header === 'GIF89a'
    }
    if (mimeType === 'image/webp') {
        return buffer.length >= 12
            && buffer.subarray(0, 4).toString('ascii') === 'RIFF'
            && buffer.subarray(8, 12).toString('ascii') === 'WEBP'
    }
    return false
}

function verifyImageBlock(block: FirmwareImageBlock | null): VerifiedFirmwareImage | null {
    if (!block) return null
    const mimeType = normalizeAllowedMime(block.mimeType)
    if (!mimeType) return null
    const decoded = decodeStrictBase64(block.data)
    if (!decoded) return null
    if (!matchesMagicBytes(mimeType, decoded.buffer)) return null
    return {
        mimeType,
        data: decoded.normalized,
        byteLength: decoded.buffer.length,
    }
}

export function extractVerifiedFirmwareImage(result: unknown): VerifiedFirmwareImage | null {
    if (typeof result === 'string') {
        const direct = verifyImageBlock(parseFirmwareImageBlock(result))
        if (direct) return direct
        try {
            const parsed = JSON.parse(result) as unknown
            if (isRecord(parsed)) return extractVerifiedFirmwareImage(parsed)
        } catch {
            return null
        }
        return null
    }
    if (!isRecord(result)) return null
    if (result['isError'] === true) return null

    const direct = verifyImageBlock(parseFirmwareImageBlock(result))
    if (direct) return direct

    if ('image' in result) {
        const nested = verifyImageBlock(parseFirmwareImageBlock(result['image']))
        if (nested) return nested
    }

    if (!Array.isArray(result['content'])) return null
    for (const item of result['content']) {
        if (typeof item === 'string') {
            const verified = verifyImageBlock(parseFirmwareImageBlock(item))
            if (verified) return verified
            continue
        }
        if (!isRecord(item)) continue
        if (item['isError'] === true) continue

        if (item['type'] === 'image') {
            if (typeof item['mimeType'] === 'string' && typeof item['data'] === 'string') {
                const verified = verifyImageBlock({
                    type: 'image',
                    mimeType: item['mimeType'],
                    data: item['data'],
                })
                if (verified) return verified
            }
            if ('image' in item) {
                const verified = verifyImageBlock(parseFirmwareImageBlock(item['image']))
                if (verified) return verified
            }
        } else if (item['type'] === 'text' && typeof item['text'] === 'string') {
            const verified = verifyImageBlock(parseFirmwareImageBlock(item['text']))
            if (verified) return verified
        }
    }

    return null
}
