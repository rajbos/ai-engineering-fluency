package com.github.rajbos.aiengineeringfluency

import java.awt.image.BufferedImage
import java.io.ByteArrayOutputStream
import java.util.Base64
import javax.imageio.ImageIO
import org.junit.jupiter.api.Assertions.assertEquals
import org.junit.jupiter.api.Assertions.assertNotNull
import org.junit.jupiter.api.Assertions.assertNull
import org.junit.jupiter.api.Assertions.assertTrue
import org.junit.jupiter.api.Test

class FluencyShareTest {

    @Test
    fun `each supported platform maps to a fixed https share page`() {
        assertTrue(FluencyShare.targetFor("linkedin")!!.url.startsWith("https://www.linkedin.com/sharing/share-offsite/?url="))
        assertEquals("https://bsky.app/intent/compose", FluencyShare.targetFor("bluesky")!!.url)
        assertEquals("https://mastodon.social/share", FluencyShare.targetFor("mastodon")!!.url)
    }

    @Test
    fun `anything else is rejected, so the webview cannot choose a destination`() {
        for (value in listOf(null, "", "twitter", "https://evil.example", "LinkedIn", "linkedin ", "javascript:alert(1)")) {
            assertNull(FluencyShare.targetFor(value), "accepted: $value")
        }
    }

    @Test
    fun `the LinkedIn url encodes the shared page`() {
        val url = FluencyShare.targetFor("linkedin")!!.url
        assertTrue(url.endsWith("https%3A%2F%2Fgithub.com%2Frajbos%2Fai-engineering-fluency"), url)
    }

    private fun pngDataUrl(): String {
        val out = ByteArrayOutputStream()
        ImageIO.write(BufferedImage(4, 3, BufferedImage.TYPE_INT_RGB), "png", out)
        return "data:image/png;base64," + Base64.getEncoder().encodeToString(out.toByteArray())
    }

    @Test
    fun `a PNG data url decodes to an image`() {
        val image = FluencyShare.decodePngDataUrl(pngDataUrl())
        assertNotNull(image)
        assertEquals(4, image!!.width)
        assertEquals(3, image.height)
    }

    @Test
    fun `malformed, non PNG and oversized data urls are rejected`() {
        assertNull(FluencyShare.decodePngDataUrl(null))
        assertNull(FluencyShare.decodePngDataUrl("https://example.com/card.png"))
        assertNull(FluencyShare.decodePngDataUrl("data:text/html;base64,PGI+"))
        assertNull(FluencyShare.decodePngDataUrl("data:image/png;base64,@@not base64@@"))
        assertNull(FluencyShare.decodePngDataUrl("data:image/png;base64,AAAA"))
        assertNull(FluencyShare.decodePngDataUrl("data:image/png;base64," + "A".repeat(23 * 1024 * 1024)))
    }
}
