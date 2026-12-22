const STOP_WAIT_MS = 2000;

/**
 * Lets a stop wait for work that is still in flight, but only for a bounded
 * time: with an unreachable database the work can take much longer than a
 * shutdown may. Never rejects and never keeps the process alive.
 */
export async function waitForInFlight(work: Promise<unknown> | null): Promise<void> {
    if (!work) return;

    let timer: NodeJS.Timeout | undefined;
    const timeout = new Promise<void>((resolve) => {
        timer = setTimeout(resolve, STOP_WAIT_MS);
        if (typeof timer.unref === 'function') {
            timer.unref();
        }
    });
    await Promise.race([work.catch(() => undefined), timeout]);
    clearTimeout(timer);
}
