import { spawn } from "node:child_process";

const safetyStopMs = Number(process.argv[2]);
const grandchild = spawn(process.execPath, ["-e", `setTimeout(() => {}, ${safetyStopMs})`], {
  stdio: "ignore",
  windowsHide: true,
});
grandchild.once("spawn", () => process.send(grandchild.pid));
grandchild.once("error", () => process.exit(1));
setTimeout(() => process.exit(2), safetyStopMs);
