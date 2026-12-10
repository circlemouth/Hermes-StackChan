import assert from 'node:assert/strict'
import test from 'node:test'
import {
    extractVerifiedFirmwareImage,
    FIRMWARE_IMAGE_MAX_BYTES,
    parseFirmwareImageBlock,
} from '../src/firmware_image.js'

const VALID_JPEG = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46])
const VALID_PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00])
const VALID_GIF = Buffer.from('GIF89a\x01\x00\x01\x00', 'binary')
const VALID_WEBP = Buffer.concat([Buffer.from('RIFF'), Buffer.from([0x04, 0, 0, 0]), Buffer.from('WEBP')])

test('extractVerifiedFirmwareImage accepts valid JPEG, PNG, GIF, and WebP in multiple wrappers', () => {
    const jpegDirect = extractVerifiedFirmwareImage({
        type: 'image',
        mimeType: 'image/jpeg',
        data: VALID_JPEG.toString('base64'),
    })
    assert.deepEqual(jpegDirect, {
        mimeType: 'image/jpeg',
        data: VALID_JPEG.toString('base64'),
        byteLength: VALID_JPEG.length,
    })

    const pngNested = extractVerifiedFirmwareImage({
        content: [{
            type: 'image',
            image: JSON.stringify({
                type: 'image',
                mimeType: 'IMAGE/PNG',
                data: VALID_PNG.toString('base64'),
            }),
        }],
    })
    assert.equal(pngNested?.mimeType, 'image/png')
    assert.equal(pngNested?.byteLength, VALID_PNG.length)

    const gifTextWrapped = extractVerifiedFirmwareImage({
        content: [{
            type: 'text',
            text: JSON.stringify({
                type: 'image',
                mimeType: 'image/gif',
                data: VALID_GIF.toString('base64'),
            }),
        }],
    })
    assert.equal(gifTextWrapped?.mimeType, 'image/gif')

    const webpJsonString = extractVerifiedFirmwareImage(JSON.stringify({
        type: 'image',
        mimeType: 'image/webp',
        data: VALID_WEBP.toString('base64'),
    }))
    assert.equal(webpJsonString?.mimeType, 'image/webp')
})

test('extractVerifiedFirmwareImage rejects error results, bad MIME, magic mismatch, and bad base64', () => {
    assert.equal(extractVerifiedFirmwareImage({
        isError: true,
        content: [{ type: 'image', mimeType: 'image/jpeg', data: VALID_JPEG.toString('base64') }],
    }), null)

    // MIME mismatch (PNG bytes declared as JPEG)
    assert.equal(extractVerifiedFirmwareImage({
        type: 'image',
        mimeType: 'image/jpeg',
        data: VALID_PNG.toString('base64'),
    }), null)

    // Disallowed MIME
    assert.equal(extractVerifiedFirmwareImage({
        type: 'image',
        mimeType: 'image/svg+xml',
        data: Buffer.from('<svg/>').toString('base64'),
    }), null)

    // Corrupted base64
    assert.equal(extractVerifiedFirmwareImage({
        type: 'image',
        mimeType: 'image/jpeg',
        data: '!!!not-base64!!!',
    }), null)

    assert.equal(parseFirmwareImageBlock('not-json'), null)
})

test('extractVerifiedFirmwareImage enforces exact 2 MiB decoded byte limit', () => {
    const exactLimit = Buffer.alloc(FIRMWARE_IMAGE_MAX_BYTES)
    VALID_JPEG.copy(exactLimit, 0)
    const ok = extractVerifiedFirmwareImage({
        type: 'image',
        mimeType: 'image/jpeg',
        data: exactLimit.toString('base64'),
    })
    assert.equal(ok?.byteLength, FIRMWARE_IMAGE_MAX_BYTES)

    const overLimit = Buffer.alloc(FIRMWARE_IMAGE_MAX_BYTES + 1)
    VALID_JPEG.copy(overLimit, 0)
    const rejected = extractVerifiedFirmwareImage({
        type: 'image',
        mimeType: 'image/jpeg',
        data: overLimit.toString('base64'),
    })
    assert.equal(rejected, null)
})
