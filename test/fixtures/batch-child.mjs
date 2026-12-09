import { readFileSync } from "node:fs";
import { createInterface } from "node:readline";

const { outcome } = JSON.parse(readFileSync("case.json", "utf8"));
const send = (event) => process.stdout.write(JSON.stringify(event) + "\n");
const commands = createInterface({ input: process.stdin });
commands.on("line", (line) => {
  const { id, type } = JSON.parse(line);
  const respond = (data) => send({ type: "response", command: type, id, success: true, data });
  if (type === "get_state") {
    respond({ model: { provider: "fixture", id: "fixture" } });
  } else if (type === "prompt") {
    respond({ disposition: "started" });
    if (outcome === "slow") return;
    send({
      type: "message_end",
      message: {
        role: "assistant", stopReason: outcome === "failed" ? "error" : "stop", errorMessage: "Fixture failure",
        content: [{ type: "text", text: "Fixture result" }],
      },
    });
    send({ type: "agent_settled", aborted: false });
  } else if (type === "abort") {
    send({ type: "agent_settled", aborted: true });
    respond();
  }
});
