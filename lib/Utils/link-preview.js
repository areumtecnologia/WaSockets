"use strict"

Object.defineProperty(exports, "__esModule", { value: true })

const dns = require("dns")
const net = require("net")
const { prepareWAMessageMedia } = require("./messages")
const {
  getHttpStream,
  extractImageThumb
} = require("./messages-media")

const THUMBNAIL_WIDTH_PX = 192
const MAX_REDIRECTS = 5
const MAX_HTML_BYTES = 512 * 1024

const isPrivateIPv4 = (ip) => {
    const parts = ip.split('.').map(Number)
    if (parts.length !== 4 || parts.some(n => !Number.isInteger(n) || n < 0 || n > 255)) {
        return true
    }
    const [a, b] = parts
    if (a === 0 || a === 10 || a === 127) return true
    if (a === 100 && b >= 64 && b <= 127) return true // CGNAT 100.64.0.0/10
    if (a === 169 && b === 254) return true // Link-local / cloud metadata
    if (a === 172 && b >= 16 && b <= 31) return true
    if (a === 192 && b === 168) return true
    if (a === 192 && b === 0 && parts[2] === 0) return true
    if (a === 198 && (b === 18 || b === 19)) return true
    if (a >= 224) return true // Multicast / reserved
    return false
}

const isPrivateIPv6 = (ip) => {
    const normalized = ip.toLowerCase().replace(/^\[|\]$/g, '')
    if (normalized === '::' || normalized === '::1') return true
    if (normalized.startsWith('::ffff:')) {
        const mapped = normalized.slice(7)
        if (net.isIPv4(mapped)) return isPrivateIPv4(mapped)
        return true
    }
    if (/^(fc|fd|fe[89ab]|ff)/i.test(normalized)) return true
    return false
}

const isBlockedIp = (address) => {
    const version = net.isIP(address)
    if (version === 4) return isPrivateIPv4(address)
    if (version === 6) return isPrivateIPv6(address)
    return true
}

const assertSafePublicUrl = async (rawUrl) => {
    let parsed
    try {
        parsed = new URL(rawUrl)
    } catch {
        throw new Error(`Invalid link preview URL: ${rawUrl}`)
    }

    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
        throw new Error(`Blocked unsupported URL protocol: ${parsed.protocol}`)
    }

    const hostname = parsed.hostname.toLowerCase().replace(/^\[|\]$/g, '')
    if (!hostname || hostname === 'localhost' || hostname.endsWith('.localhost') || hostname.endsWith('.local')) {
        throw new Error(`Blocked private hostname in link preview: ${hostname}`)
    }

    if (net.isIP(hostname)) {
        if (isBlockedIp(hostname)) {
            throw new Error(`Blocked private IP in link preview: ${hostname}`)
        }
        return parsed.toString()
    }

    const records = await dns.promises.lookup(hostname, { all: true })
    if (!records || records.length === 0) {
        throw new Error(`Could not resolve hostname: ${hostname}`)
    }
    for (const rec of records) {
        if (isBlockedIp(rec.address)) {
            throw new Error(`Blocked link preview target resolving to private IP: ${rec.address}`)
        }
    }

    return parsed.toString()
}

const decodeHtmlEntities = (str) => {
    if (!str) return ''
    return str
        .replace(/&amp;/gi, '&')
        .replace(/&lt;/gi, '<')
        .replace(/&gt;/gi, '>')
        .replace(/&quot;/gi, '"')
        .replace(/&#39;|&apos;/gi, "'")
        .replace(/&#(\d+);/g, (_, code) => {
            const cp = Number(code)
            return Number.isFinite(cp) && cp >= 0 && cp <= 0x10ffff ? String.fromCodePoint(cp) : ''
        })
        .replace(/&#x([0-9a-f]+);/gi, (_, hex) => {
            const cp = parseInt(hex, 16)
            return Number.isFinite(cp) && cp >= 0 && cp <= 0x10ffff ? String.fromCodePoint(cp) : ''
        })
        .trim()
}

const extractMetaContent = (html, keys) => {
    const metaTags = html.match(/<meta\b[^>]*>/gi) || []
    for (const tag of metaTags) {
        const attrMatch = tag.match(/\b(?:property|name)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/i)
        const key = (attrMatch?.[1] || attrMatch?.[2] || attrMatch?.[3] || '').toLowerCase().trim()
        if (!keys.includes(key)) continue
        const contentMatch = tag.match(/\bcontent\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/i)
        const value = contentMatch?.[1] ?? contentMatch?.[2] ?? contentMatch?.[3]
        if (value) return decodeHtmlEntities(value)
    }
    return undefined
}

const parseOpenGraphFromHtml = (html, finalUrl) => {
    const titleMatch = html.match(/<title\b[^>]*>([\s\S]*?)<\/title>/i)
    const title = extractMetaContent(html, ['og:title', 'twitter:title'])
        || (titleMatch ? decodeHtmlEntities(titleMatch[1].replace(/\s+/g, ' ')) : undefined)
    const description = extractMetaContent(html, ['og:description', 'twitter:description', 'description'])
    const canonicalUrl = extractMetaContent(html, ['og:url']) || finalUrl
    const rawImage = extractMetaContent(html, ['og:image:secure_url', 'og:image', 'twitter:image'])

    let imageUrl
    if (rawImage) {
        try {
            imageUrl = new URL(rawImage, finalUrl).toString()
        } catch {
            imageUrl = undefined
        }
    }

    return {
        title,
        description,
        url: canonicalUrl,
        images: imageUrl ? [{ url: imageUrl }] : []
    }
}

const fetchSafeHtml = async (startUrl, fetchOpts = {}) => {
    let currentUrl = await assertSafePublicUrl(startUrl)
    const timeoutMs = fetchOpts.timeout || fetchOpts.timeoutMs || 3000

    for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
        const signal = fetchOpts.signal || AbortSignal.timeout(timeoutMs)
        const response = await fetch(currentUrl, {
            method: 'GET',
            redirect: 'manual',
            headers: {
                'user-agent': 'WhatsApp/2.23.20.0 A',
                'accept': 'text/html,application/xhtml+xml;q=0.9,*/*;q=0.8',
                ...(fetchOpts.headers || {})
            },
            dispatcher: fetchOpts.dispatcher,
            signal
        })

        if (response.status >= 300 && response.status < 400) {
            const location = response.headers.get('location')
            await response.body?.cancel?.().catch(() => {})
            if (!location) {
                throw new Error(`Redirect without location header from ${currentUrl}`)
            }
            if (hop === MAX_REDIRECTS) {
                throw new Error(`Too many redirects while fetching link preview for ${startUrl}`)
            }
            const nextUrl = new URL(location, currentUrl).toString()
            currentUrl = await assertSafePublicUrl(nextUrl)
            continue
        }

        if (!response.ok) {
            await response.body?.cancel?.().catch(() => {})
            throw new Error(`Failed to fetch link preview (HTTP ${response.status})`)
        }

        const contentType = (response.headers.get('content-type') || '').toLowerCase()
        if (contentType && !contentType.includes('text/html') && !contentType.includes('application/xhtml')) {
            await response.body?.cancel?.().catch(() => {})
            return { html: '', finalUrl: currentUrl }
        }

        const reader = response.body?.getReader?.()
        if (!reader) {
            const text = (await response.text()).slice(0, MAX_HTML_BYTES)
            return { html: text, finalUrl: currentUrl }
        }

        const chunks = []
        let totalBytes = 0
        try {
            while (totalBytes < MAX_HTML_BYTES) {
                const { done, value } = await reader.read()
                if (done) break
                const remaining = MAX_HTML_BYTES - totalBytes
                if (value.byteLength > remaining) {
                    chunks.push(Buffer.from(value.subarray(0, remaining)))
                    totalBytes += remaining
                    await reader.cancel().catch(() => {})
                    break
                }
                chunks.push(Buffer.from(value))
                totalBytes += value.byteLength
            }
        } finally {
            reader.releaseLock?.()
        }

        return {
            html: Buffer.concat(chunks).toString('utf-8'),
            finalUrl: currentUrl
        }
    }

    throw new Error(`Too many redirects while fetching link preview for ${startUrl}`)
}

/** Fetches an image and generates a thumbnail for it */
const getCompressedJpegThumbnail = async (url, { thumbnailWidth, fetchOpts }) => {
    const safeUrl = await assertSafePublicUrl(url)
    const stream = await getHttpStream(safeUrl, fetchOpts)
    const result = await extractImageThumb(stream, thumbnailWidth)
    return result
}

/**
 * Given a piece of text, checks for any URL present, generates link preview for the same and returns it
 * Return undefined if the fetch failed or no URL was found
 * @param text first matched URL in text
 * @returns the URL info required to generate link preview
 */
const getUrlInfo = async (text, opts = { thumbnailWidth: THUMBNAIL_WIDTH_PX, fetchOpts: { timeout: 3000 } }) => {
    try {
        let previewLink = text

        if (!text.startsWith('https://') && !text.startsWith('http://')) {
            previewLink = 'https://' + previewLink
        }

        const { html, finalUrl } = await fetchSafeHtml(previewLink, opts.fetchOpts)
        const info = html ? parseOpenGraphFromHtml(html, finalUrl) : null

        if (info && 'title' in info && info.title) {
            let image = info.images?.[0]?.url
            if (image) {
                try {
                    image = await assertSafePublicUrl(image)
                } catch {
                    image = undefined
                }
            }

            const urlInfo = {
                'canonical-url': info.url,
                'matched-text': text,
                title: info.title,
                description: info.description,
                originalThumbnailUrl: image
            }

            if (image && opts.uploadImage) {
                const { imageMessage } = await prepareWAMessageMedia({ image: { url: image } }, {
                    upload: opts.uploadImage,
                    mediaTypeOverride: 'thumbnail-link',
                    options: opts.fetchOpts
                })

                urlInfo.jpegThumbnail = imageMessage?.jpegThumbnail ? Buffer.from(imageMessage.jpegThumbnail) : undefined
                urlInfo.highQualityThumbnail = imageMessage || undefined
            }
            else if (image) {
                try {
                    urlInfo.jpegThumbnail = (await getCompressedJpegThumbnail(image, opts)).buffer
                }
                catch (error) {
                    opts.logger?.debug({ err: error.stack, url: previewLink }, 'error in generating thumbnail')
                }
            }
            return urlInfo
        }
    }
    catch (error) {
        if (!error.message?.includes('receive a valid')) {
            throw error
        }
    }
}

module.exports = {
  getUrlInfo,
  assertSafePublicUrl
}
