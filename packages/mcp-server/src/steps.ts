/**
 * Long work that can pause at each `yield`. A server shared by several people runs it a few milliseconds at a time and
 * answers the others in between; everyone else runs it in one go with `runSteps`. `yield "long"` says that what comes next
 * fills the memory with a large account, so that server can make it wait before it starts.
 */
export type Steps<T> = Generator<"long" | undefined, T, undefined>;

/** Who decides when long work pauses (`SilgoriServerOptions.runSteps`). */
export type RunSteps = <T>(steps: Steps<T>) => Promise<T>;

/** Runs the work to the end without pausing. */
export function runSteps<T>(steps: Steps<T>): T {
  for (;;) {
    const step = steps.next();
    if (step.done) return step.value;
  }
}
