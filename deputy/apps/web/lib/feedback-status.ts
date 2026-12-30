import { cloudEnabled } from "../../../agent/lib/cloud-queue";
import { listFactory } from "../../../agent/lib/factory";

export async function feedbackStatus() {
  return { items: await listFactory(50), enabled: cloudEnabled() };
}
