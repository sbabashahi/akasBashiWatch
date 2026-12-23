// Values shared by the watch page and the Side Service.

/**
 * Message method the watch page sends to start the frame stream, and again
 * while the page is open to keep it going (see STREAM_LEASE_MS).
 */
export const METHOD_START_STREAM = 'akasBashi.startStream'

/** Message method the watch page sends when it closes, to stop the stream at once. */
export const METHOD_STOP_STREAM = 'akasBashi.stopStream'

/**
 * The Side Service stops sending frames this long after the last start
 * message, so a page that closed without saying so does not fill the
 * Bluetooth queue. The page renews it well before it runs out.
 */
export const STREAM_LEASE_MS = 6000

/** Marks files sent by our Side Service, so the page ignores any others. */
export const FRAME_FILE_SOURCE = 'akasBashi.frame'
