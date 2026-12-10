import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { extractFirstDisplayImage, registerMediaFile, resolveDisplayImageSource, setObservedMediaBaseUrl, stripMediaForSpeech } from '../src/media.ts'

test('media helpers extract MEDIA paths, publish local URLs, and strip speech text', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'stackchan-media-'))
    const imagePath = path.join(dir, 'image.png')
    fs.writeFileSync(imagePath, Buffer.from([0x89, 0x50, 0x4e, 0x47]))

    setObservedMediaBaseUrl('http://stackchan.local:8765')

    const reply = `MEDIA:${imagePath}\nこちらを表示します`
    assert.equal(extractFirstDisplayImage(reply), imagePath)
    assert.equal(stripMediaForSpeech(reply), 'こちらを表示します')

    const url = resolveDisplayImageSource(`MEDIA:${imagePath}`)
    assert.ok(url?.startsWith('http://stackchan.local:8765/media/'))

    fs.rmSync(dir, { recursive: true, force: true })
})


test('file URLs decode escaped names and reject remote hosts or malformed escapes', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'stackchan-media-'))
    try {
        const imagePath = path.join(dir, 'space 日本語.png')
        fs.writeFileSync(imagePath, Buffer.from([0x89, 0x50, 0x4e, 0x47]))
        const url = pathToFileURL(imagePath)
        assert.ok(resolveDisplayImageSource(url.href)?.includes('/media/'))
        url.hostname = 'localhost'
        assert.ok(resolveDisplayImageSource(url.href)?.includes('/media/'))
        url.hostname = 'nonlocal.invalid'
        assert.equal(resolveDisplayImageSource(url.href), null)
        url.hostname = ''
        url.pathname += '%ZZ'
        assert.equal(resolveDisplayImageSource(url.href), null)
    } finally {
        fs.rmSync(dir, { recursive: true, force: true })
    }
})

test('media files are capped at the firmware limit and errors omit file paths', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'stackchan-media-'))
    try {
        const imagePath = path.join(dir, 'image.png')
        fs.writeFileSync(imagePath, Buffer.alloc(2 * 1024 * 1024))
        assert.ok(registerMediaFile(imagePath).includes('/media/'))
        fs.truncateSync(imagePath, 2 * 1024 * 1024 + 1)
        assert.throws(() => registerMediaFile(imagePath), { message: 'Media file is too large for StackChan display' })
        assert.throws(() => registerMediaFile(path.join(dir, 'missing.png')), { message: 'Media file is unavailable' })
        assert.throws(() => registerMediaFile(path.join(dir, 'image.txt')), { message: 'Unsupported image type for StackChan display' })
        const directory = path.join(dir, 'folder.png')
        fs.mkdirSync(directory)
        assert.throws(() => registerMediaFile(directory), { message: 'Media path is not a file' })
    } finally {
        fs.rmSync(dir, { recursive: true, force: true })
    }
})
