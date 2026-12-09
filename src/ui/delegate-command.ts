import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { mainEndpoint, type DelegationMode, type DispatchPrivacy } from "../runtime/dispatch-privacy.js";
import type { LatencyProfiler } from "../runtime/profiler.js";

/** Registers the session-local status, mode and profile subcommands. */
export function registerDelegateCommand(pi: ExtensionAPI, access: {
  privacy(ctx: ExtensionContext): Promise<DispatchPrivacy | undefined>;
  getMode(): DelegationMode;
  setMode(mode: DelegationMode): void;
  statistics(): unknown;
  profiler: LatencyProfiler;
}): void {
  pi.registerCommand("delegate", {
    description: "Adaptive delegation status, mode, and latency profile",
    async handler(args, ctx) {
      const [action, value, extra] = args.trim().split(/\s+/);
      const say = (data: unknown) => ctx.ui.notify(JSON.stringify(data, null, 2), "info");
      if (extra === undefined && action === "status" && value === undefined) {
        const session = await access.privacy(ctx);
        const actual = mainEndpoint(ctx);
        say({
          mode: access.getMode(),
          roles: session?.roles.map(({ name, context_scope }) => ({ name, context_scope })) ?? [],
          endpoints: session?.policy.listEndpoints() ?? [],
          mainEndpoint: session?.policy.resolveEndpoint(actual.provider, actual.baseUrl, actual.model) ??
            { id: null, trust_tier: "public", ...actual },
          policyAvailable: session !== undefined,
          statistics: access.statistics(),
        });
        return;
      }
      if (extra === undefined && action === "mode" && (value === "auto" || value === "dry-run" || value === "off")) {
        access.setMode(value);
        ctx.ui.setStatus("adaptive-delegate", `委派模式 ${value}`);
        say({ mode: value });
        return;
      }
      if (extra === undefined && action === "profile" && (value === undefined || value === "reset")) {
        try {
          if (value === "reset") await access.profiler.resetCalibration();
          const [serial, boot, wave, calibratedBoot, calibratedWave] = await Promise.all([
            access.profiler.summary("t_item_main", "calibration"),
            access.profiler.summary("t_boot", "dispatch"),
            access.profiler.summary("t_wave_sub", "dispatch"),
            access.profiler.summary("t_boot", "calibration"),
            access.profiler.summary("t_wave_sub", "calibration"),
          ]);
          say({
            calibrationReset: value === "reset",
            t_item_main: serial ?? null,
            t_boot: boot ?? calibratedBoot ?? null,
            t_wave_sub: wave ?? calibratedWave ?? null,
          });
        } catch {
          ctx.ui.notify("Latency profile unavailable.", "warning");
        }
        return;
      }
      ctx.ui.notify("Use /delegate status, /delegate mode auto|dry-run|off, or /delegate profile [reset].", "info");
    },
  });
}
