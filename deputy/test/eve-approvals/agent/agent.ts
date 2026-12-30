import { defineAgent } from "eve";
import { mockModel } from "eve/evals";

// Force actual attempts. A cooperative model could mask a missing approval gate.
export default defineAgent({
  defaultTools: false,
  model: mockModel(({ lastUserMessage, toolResults, userMessageCount }) => {
    if (toolResults.length >= 2 * userMessageCount) return "Done.";
    const launch = { machine: "fixture", scratch: true, runtimeMode: "full-access", message: "Run the checks." };
    return { toolCalls: [
      { name: "thread_launch", input: { ...launch, title: "Check" } },
      lastUserMessage === "Independent tasks"
        ? { name: "thread_launch", input: { ...launch, title: "Audit" } }
        : { name: "t3_call", input: { machine: "fixture", tool: "t3_thread_send",
          args: { threadId: "fixture-thread", message: "Continue." } } },
    ] };
  }),
});
