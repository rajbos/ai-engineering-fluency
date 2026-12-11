import { createBusyTracker } from '../../src/utils/busyTracker';

/**
 * What this window's extension host is doing. Wrap a step that loops over sessions, or that handles a lot of
 * data at once, so the "event loop stalled" warning can name it.
 */
export const busy = createBusyTracker();
