package com.github.rajbos.aiengineeringfluency

import java.awt.image.BufferedImage
import java.io.ByteArrayInputStream
import java.net.URLEncoder
import java.util.Base64
import javax.imageio.ImageIO

/**
 * Allow-lists and decoding for the Fluency Score "share" buttons of the maturity view.
 *
 * The bundle posts `shareToSocial { platform, dataUrl }` (a rendered PNG card) and
 * `copyText { text }`. As in the VS Code host (`MaturityPanel`), the platform is checked
 * against a fixed list and the destination is looked up here, so nothing the webview
 * sends can become a URL. Pure functions so they can be unit-tested without an IDE.
 *
 * The Visual Studio host's `shareToLinkedIn`/`shareToBluesky`/`shareToMastodon` commands
 * are not posted by the current bundle, so this plugin follows the bundle's real protocol.
 */
internal object FluencyShare {
    /** What the share cards link to. */
    const val SHARE_PAGE_URL = "https://github.com/rajbos/ai-engineering-fluency"

    /** Upper bound for a decoded card image, so a hostile or broken message cannot exhaust memory. */
    private const val MAX_IMAGE_BYTES = 16 * 1024 * 1024
    private const val PNG_DATA_URL_PREFIX = "data:image/png;base64,"

    data class Target(val platformName: String, val url: String)

    /** The compose/share page for [platform] (`linkedin`, `bluesky`, `mastodon`), or null for anything else. */
    fun targetFor(platform: String?): Target? = when (platform) {
        "linkedin" -> Target(
            "LinkedIn",
            "https://www.linkedin.com/sharing/share-offsite/?url=" +
                URLEncoder.encode(SHARE_PAGE_URL, "UTF-8").replace("+", "%20"),
        )
        "bluesky" -> Target("Bluesky", "https://bsky.app/intent/compose")
        "mastodon" -> Target("Mastodon", "https://mastodon.social/share")
        else -> null
    }

    /** Decodes a `data:image/png;base64,...` URL to an image, or null when it is not a valid PNG data URL. */
    fun decodePngDataUrl(dataUrl: String?): BufferedImage? {
        if (dataUrl == null || !dataUrl.startsWith(PNG_DATA_URL_PREFIX)) return null
        // Base64 inflates by 4/3; refuse before decoding rather than after.
        if ((dataUrl.length - PNG_DATA_URL_PREFIX.length) / 4 * 3 > MAX_IMAGE_BYTES) return null
        return runCatching {
            val bytes = Base64.getDecoder().decode(dataUrl.substring(PNG_DATA_URL_PREFIX.length))
            ImageIO.read(ByteArrayInputStream(bytes))
        }.getOrNull()
    }
}
