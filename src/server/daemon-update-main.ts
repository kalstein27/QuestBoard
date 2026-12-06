import { runStandaloneSupervisor } from "./daemon-update-supervisor.js";

const config = process.env.QUESTBOARD_UPDATE_CONFIG;
if (!config || process.argv.includes("--managed-service")) {
  throw new Error("Standalone supervisor requires an explicit local QUESTBOARD_UPDATE_CONFIG");
}
await runStandaloneSupervisor(config, process.argv.includes("--tailnet"));
