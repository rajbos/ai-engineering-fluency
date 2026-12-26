/**
 * When an update result is announced with an OS notification. Free of `electron` so it can be
 * unit-tested; updater.ts asks it before every notification.
 */

export type UpdateNotice = 'up-to-date' | 'failed' | 'unavailable' | 'ready';

export interface UpdateNoticeContext {
    /** The user asked for this check from a menu, so its outcome needs an answer. */
    manual: boolean;
    /** The About window is on screen and already shows the outcome. */
    statusVisible: boolean;
}

export function shouldNotifyUpdate(notice: UpdateNotice, { manual, statusVisible }: UpdateNoticeContext): boolean {
    if (statusVisible) { return false; }
    // An update that is ready is news whoever asked; the other outcomes only answer a question.
    return notice === 'ready' || manual;
}
