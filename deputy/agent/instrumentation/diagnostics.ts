import { defineInstrumentation } from "eve/instrumentation";

import { observeLifecycle } from "../lib/diagnostics";

export default defineInstrumentation({
  // This policy applies only to this destination, including in development.
  tracePolicy: () => ({ emit: true, recordInputs: false, recordOutputs: false }),
  events: {
    "turn.started": observeLifecycle,
    "turn.settled": observeLifecycle,
    "delivery.consumed": observeLifecycle,
    "delivery.settled": observeLifecycle,
    "model.started": observeLifecycle,
    "model.retried": observeLifecycle,
    "model.settled": observeLifecycle,
    "model.call.started": observeLifecycle,
    "model.call.settled": observeLifecycle,
    "call.requested": observeLifecycle,
    "call.settled": observeLifecycle,
    "interaction.opened": observeLifecycle,
    "interaction.settled": observeLifecycle,
  },
});
