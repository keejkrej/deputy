import { defineSandbox } from "eve/sandbox";
import { HostSandbox } from "eve/sandbox/host";

// Disable Eve dev's automatic sandbox package install. The fixture exposes only the two stubbed tools.
export const environment = HostSandbox.environment({ inheritEnv: false });
export default defineSandbox(() => environment.open());
