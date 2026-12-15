import * as core from "@actions/core";

/** The part of `process` that cancellation listens on; narrowed for tests. */
export interface SignalSource {
  once(event: "SIGINT" | "SIGTERM", listener: () => void): unknown;
}

/**
 * Turn the runner's cancellation signals into an AbortSignal. When a workflow
 * run is cancelled the runner sends SIGINT, then SIGTERM a few seconds later,
 * then kills the process. Handling the first stops the agent the way a budget
 * stop does, so finished edits land as a proposal and the tracking comment says
 * what happened instead of staying on "Working on it…". Listening also keeps the
 * default handler from exiting the process before that.
 */
export function listenForCancellation(source: SignalSource = process): AbortSignal {
  const controller = new AbortController();
  const cancel = (signal: string) => () => {
    if (controller.signal.aborted) return;
    core.warning(`Received ${signal}: stopping the agent and proposing any partial work.`);
    controller.abort();
  };
  source.once("SIGINT", cancel("SIGINT"));
  source.once("SIGTERM", cancel("SIGTERM"));
  return controller.signal;
}
