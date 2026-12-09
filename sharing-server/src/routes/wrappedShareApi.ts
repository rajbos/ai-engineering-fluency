import { Hono } from 'hono';
import { bodyLimit } from 'hono/body-limit';
import { requireBearerAuth, checkUploadRateLimit, type AuthVariables } from '../auth.js';
import { MAX_WRAPPED_SHARE_BODY_BYTES, wrappedSharingEnabled, wrappedShareTtlDays } from '../config.js';
import { decodeWrappedImage, validateWrappedSharePayload, wrappedPeriodKey } from '../validation/wrappedShareSchema.js';
import { SHARE_ID_RE, deleteWrappedShare, listWrappedSharesForUser, purgeExpiredWrappedShares, upsertWrappedShare, type OwnShare } from '../wrappedShares.js';

/**
 * Publishing a Wrapped review (mounted at `/api/wrapped-shares`). Bearer-authenticated like
 * every upload: only a signed-in member (and, with `ALLOWED_GITHUB_ORG`, only an org member)
 * can put something on the anonymous `/w/<id>` page, and the owner always comes from the
 * token, never the body. A member sees and removes only their own shares.
 */
export const wrappedShareApi = new Hono<{ Variables: AuthVariables }>();

const DISABLED = { error: 'Wrapped sharing is not enabled on this server.' };

function describe(share: OwnShare): OwnShare & { path: string } {
	return { ...share, path: `/w/${share.id}` };
}

wrappedShareApi.post('/', bodyLimit({
	maxSize: MAX_WRAPPED_SHARE_BODY_BYTES,
	onError: (c) => c.json({ error: `Request body too large (max ${MAX_WRAPPED_SHARE_BODY_BYTES} bytes).` }, 413),
}), requireBearerAuth, async (c) => {
	c.header('Cache-Control', 'private, no-store');
	if (!wrappedSharingEnabled()) { return c.json(DISABLED, 403); }
	const user = c.get('user');
	if (!checkUploadRateLimit(user.id)) {
		return c.json({ error: 'Rate limit exceeded — max 100 uploads per hour.' }, 429);
	}
	let body: unknown;
	try {
		body = await c.req.json();
	} catch {
		return c.json({ error: 'Invalid JSON body.' }, 400);
	}
	if (typeof body !== 'object' || body === null || Array.isArray(body)) { return c.json({ error: 'Body must be a JSON object.' }, 400); }
	const { payload: rawPayload, image: rawImage, ...rest } = body as Record<string, unknown>;
	if (Object.keys(rest).length > 0) { return c.json({ error: `Unknown field "${Object.keys(rest)[0]}".` }, 400); }
	const payload = validateWrappedSharePayload(rawPayload);
	if (!payload.ok) { return c.json({ error: payload.error }, 400); }
	const image = decodeWrappedImage(rawImage);
	if (!image.ok) { return c.json({ error: image.error }, 400); }
	purgeExpiredWrappedShares();
	const share = upsertWrappedShare(user.id, wrappedPeriodKey(payload.value.period), payload.value, image.value, wrappedShareTtlDays());
	return c.json({ ok: true, ...describe(share) });
});

wrappedShareApi.get('/', requireBearerAuth, (c) => {
	c.header('Cache-Control', 'private, no-store');
	return c.json({ shares: listWrappedSharesForUser(c.get('user').id).map(describe) });
});

wrappedShareApi.delete('/:id', requireBearerAuth, (c) => {
	c.header('Cache-Control', 'private, no-store');
	const id = c.req.param('id');
	if (!id || !SHARE_ID_RE.test(id) || !deleteWrappedShare(c.get('user').id, id)) { return c.json({ error: 'Not found' }, 404); }
	return c.json({ ok: true });
});
