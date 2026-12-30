import { cloudDispatchMode } from "../../../agent/lib/cloud-queue";
import { listFactoryPage } from "../../../agent/lib/factory";

export async function feedbackStatus(before?: string) {
  const dispatch = cloudDispatchMode();
  return { ...await listFactoryPage(50, before), enabled: dispatch !== undefined, dispatch };
}
