import { spawn } from "node:child_process";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";

const args = process.argv.slice(2);
const argument = (flag) => args[args.indexOf(flag) + 1];
const provider = argument("--provider");
const model = argument("--model");
const safetyStopMs = 45_000;
const send = (record) => process.stdout.write(JSON.stringify(record) + "\n");
const response = (command, data) => send({
  id: command.id, type: "response", command: command.type, success: true, data,
});
const assistant = (text, stopReason = "stop", errorMessage) => ({
  type: "message_end",
  message: { role: "assistant", stopReason, errorMessage, content: [{ type: "text", text }] },
});
const settled = (aborted = false) => ({ type: "agent_settled", aborted });
const answer = (text) => {
  send(assistant(text));
  send(settled());
};

let waitingForAbort = false;
let delayedPrompt;
let ignoreAbort = false;
const input = createInterface({ input: process.stdin });
process.stderr.write("rpc fixture diagnostics\n");

input.on("line", (line) => {
  const command = JSON.parse(line);
  if (command.type === "get_state") {
    if (provider === "no-ready") return;
    response(command, { model: { provider, id: model } });
    return;
  }
  if (command.type === "abort") {
    if (ignoreAbort) {
      send({ type: "fixture_abort_received" });
      return;
    }
    if (waitingForAbort) send(settled(true));
    response(command);
    if (delayedPrompt) response(delayedPrompt, { disposition: "started" });
    waitingForAbort = false;
    delayedPrompt = undefined;
    return;
  }

  switch (command.message) {
    case "split":
      splitFrames(command);
      break;
    case "handled":
      response(command, { disposition: "handled" });
      break;
    case "deadline":
    case "ignore-abort":
      response(command, { disposition: "started" });
      waitingForAbort = true;
      ignoreAbort = command.message === "ignore-abort";
      send({ type: "agent_end", messages: [], willRetry: true });
      break;
    case "abort-before-prompt-response":
      waitingForAbort = true;
      delayedPrompt = command;
      break;
    case "inspect":
      response(command, { disposition: "started" });
      answer(JSON.stringify({
        args,
        cwd: process.cwd(),
        offline: process.env.PI_OFFLINE ?? null,
        publicMarker: process.env.PI_W02_PUBLIC_MARKER ?? null,
        privateMarkerPresent: "PI_W02_PRIVATE_MARKER" in process.env,
        hasPath: Object.keys(process.env).some((key) => key.toUpperCase() === "PATH"),
      }));
      break;
    case "model-error":
      response(command, { disposition: "started" });
      send(assistant("", "error", "fixture model failure"));
      send(settled());
      break;
    case "empty":
      response(command, { disposition: "started" });
      answer("");
      break;
    case "invalid-stdout":
      response(command, { disposition: "started" });
      process.stdout.write("unexpected stdout diagnostics\n");
      break;
    case "stubborn":
      response(command, { disposition: "started" });
      stayAliveAfterEof();
      const descendant = spawn(process.execPath, ["-e", `setTimeout(() => {}, ${safetyStopMs})`], {
        stdio: "ignore",
        windowsHide: true,
      });
      descendant.once("spawn", () => answer(String(descendant.pid)));
      descendant.once("error", reportChildError);
      break;
    case "stubborn-tree":
      response(command, { disposition: "started" });
      stayAliveAfterEof();
      const middle = spawn(process.execPath, [
        fileURLToPath(new URL("./rpc-descendant.mjs", import.meta.url)), String(safetyStopMs),
      ], {
        stdio: ["ignore", "ignore", "ignore", "ipc"],
        windowsHide: true,
      });
      middle.once("message", (grandchildPid) => answer(JSON.stringify([middle.pid, grandchildPid])));
      middle.once("error", reportChildError);
      break;
    default:
      response(command, { disposition: "started" });
      answer(command.message);
  }
});

function stayAliveAfterEof() {
  setInterval(() => {}, 1_000);
  setTimeout(() => process.exit(2), safetyStopMs);
}

function reportChildError(error) {
  send(assistant("", "error", error.message));
  send(settled());
}

function splitFrames(command) {
  send(assistant("", "error", "retryable fixture failure"));
  send({ type: "agent_end", messages: [], willRetry: true });

  // Split a UTF-8 character and the CRLF across separate writes.
  const text = "分帧\u2028完成";
  const message = Buffer.from(JSON.stringify(assistant(text)) + "\r\n");
  const split = message.indexOf(Buffer.from("分")) + 1;
  process.stdout.write(message.subarray(0, split));
  setTimeout(() => {
    process.stdout.write(message.subarray(split, -1));
    setTimeout(() => {
      process.stdout.write("\n" + JSON.stringify(settled()) + "\r\n");
      response(command, { disposition: "started" });
    }, 15);
  }, 15);
}
