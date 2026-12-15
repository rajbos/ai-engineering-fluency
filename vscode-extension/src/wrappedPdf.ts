/**
 * The Wrapped story as a PDF: one full-bleed widescreen page per picture the webview rendered, so
 * it can be posted where a document is shown page by page (a LinkedIn document post).
 */

/** Points; 13.33 x 7.5 inch, the usual widescreen slide and the shape of the rendered pages. */
const PAGE_WIDTH = 960;
const PAGE_HEIGHT = 540;
/** The story has under twenty slides, so anything near this is not ours. */
const MAX_PAGES = 60;
/** LinkedIn takes documents up to 100 MB; the story is a few MB. */
const MAX_PAGES_BYTES = 100 * 1024 * 1024;

function toBytes(value: unknown): Uint8Array | undefined {
	return value instanceof Uint8Array ? value : value instanceof ArrayBuffer ? new Uint8Array(value) : undefined;
}

/** The JPEG pages posted by the webview, or undefined when any is not one or they are implausibly many or large. */
export function readJpegPages(pages: unknown): Uint8Array[] | undefined {
	if (!Array.isArray(pages) || pages.length === 0 || pages.length > MAX_PAGES) { return undefined; }
	const read = pages.map(toBytes).filter((page): page is Uint8Array => page !== undefined && page.length > 3 && page[0] === 0xff && page[1] === 0xd8 && page[2] === 0xff);
	const size = read.reduce((sum, page) => sum + page.length, 0);
	return read.length === pages.length && size <= MAX_PAGES_BYTES ? read : undefined;
}

/** The PDF file: every picture fills its own page. */
export async function buildStoryPdf(pages: readonly Uint8Array[], title: string): Promise<Uint8Array> {
	const { jsPDF } = await import('jspdf');
	const pdf = new jsPDF({ orientation: 'landscape', unit: 'pt', format: [PAGE_WIDTH, PAGE_HEIGHT] });
	pdf.setProperties({ title });
	pages.forEach((page, index) => {
		if (index > 0) { pdf.addPage([PAGE_WIDTH, PAGE_HEIGHT], 'landscape'); }
		pdf.addImage(page, 'JPEG', 0, 0, PAGE_WIDTH, PAGE_HEIGHT, `page-${index + 1}`);
	});
	return new Uint8Array(pdf.output('arraybuffer'));
}
