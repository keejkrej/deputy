import { defineEvalConfig } from "eve/evals";
import { saveMachine } from "../../../agent/lib/t3/machines";
import { sqliteStore } from "../../../agent/lib/store";

export default defineEvalConfig({
  async setup() {
    const store = sqliteStore(process.env.DEPUTY_STORE_DIR!);
    try {
      await saveMachine(store, {
        label: "fixture", mcpUrl: "https://t3.invalid", environmentId: "env_test", tokenEnc: "fixture",
        expiresAt: new Date(Date.now() + 300_000).toISOString(), scope: "orchestration:operate settings:write",
        accessLevel: "full-access", status: "active", connectedAt: new Date().toISOString(),
      });
    } finally { store.close(); }
  },
});
