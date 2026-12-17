/**
 * Waiting, for the extensions that wait: a retry in a couple of seconds, a shutdown that gives
 * a request a moment to finish.
 *
 * @module
 */

/** Resolves after `ms`. The timer does not keep pi alive on its own: it only ever bounds a wait. */
export function sleep(ms: number): Promise<void> {
	return new Promise((resolve) => {
		const timer = setTimeout(resolve, ms);
		// `unref` is Node's; a runtime without it simply keeps the timer.
		timer.unref?.();
	});
}

/** Resolves after `ms`, or as soon as `signal` aborts, whichever comes first. */
export function pause(ms: number, signal: AbortSignal): Promise<void> {
	return new Promise((resolve) => {
		const finish = () => {
			clearTimeout(timer);
			signal.removeEventListener("abort", finish);
			resolve();
		};
		const timer = setTimeout(finish, ms);
		timer.unref?.();
		signal.addEventListener("abort", finish, { once: true });
		// A signal that is aborted already does not fire the event.
		if (signal.aborted) finish();
	});
}
