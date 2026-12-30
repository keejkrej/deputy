import { defineMemory, defineMemoryProvider } from "eve/memory";

import { memoryOwner, preferenceTools, recallPreferences } from "../lib/personal-memory";

// A fixed namespace survives a Railway release. Eve locks the resulting
// scope to the authenticated owner. No turn completion or transcript capture.
export default defineMemory({
  namespace: "deputy-approved-preferences-v1",
  scope: ({ session }) => memoryOwner(session),
  supersede: "hide",
  provider: defineMemoryProvider({
    recall: {
      "turn.started": ({ session, memory }) => recallPreferences(session, memory.scope),
    },
    async tools({ session, memory }) {
      const owner = memoryOwner(session);
      return owner && owner === memory.scope.value ? preferenceTools(memory.scope) : null;
    },
  }),
});
