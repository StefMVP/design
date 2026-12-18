import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { z } from "zod";
import { FindingSchema } from "../src/schemas.ts";

const BIN = resolve(import.meta.dir, "..", "bin", "design");

const UiJsonSchema = z.object({ findings: z.array(FindingSchema) });
const AuditJsonSchema = z.object({
  runs: z.array(
    z.object({
      route: z.string(),
      findings: z.array(FindingSchema),
      ignored_rules: z.array(z.string()).optional(),
    }),
  ),
});

async function runCli(
  args: readonly string[],
  cwd: string,
): Promise<{ code: number; stdout: string }> {
  const proc = Bun.spawn([BIN, ...args], { cwd, stdout: "pipe", stderr: "pipe" });
  const [stdout, code] = await Promise.all([new Response(proc.stdout).text(), proc.exited]);
  return { code, stdout };
}

type Variant = "bounce" | "stable";

// Store x product matrix (H30-2g) plus a shipment checklist row (H30-1a/1e/1f).
// bounce: auto table layout, in-flow "Live" badge next to the toggle, in-flow
// "Saving" line under the checklist. stable: fixed layout with <col> widths, the
// badge is absolutely positioned and the spinner sits in a reserved slot.
function matrixPage(variant: Variant): string {
  const bounce = variant === "bounce";
  const stores = [
    ["4101", "1 Main St", true],
    ["4108", "22 Oak Ave", false],
    ["4112", "9 Elm Rd", false],
  ] as const;
  const rows = stores
    .map(
      ([num, addr, live]) => `
      <tr data-key="${num}">
        <td>${num}</td>
        <td>${addr}</td>
        ${["Pace", "Video", "Vision"]
          .map(
            (p) =>
              `<td class="m"><span class="wrap"><button type="button" class="chk" aria-pressed="true" aria-label="${p} for ${num}"></button>${
                live && p === "Pace" ? '<span class="live">Live</span>' : ""
              }</span></td>`,
          )
          .join("")}
      </tr>`,
    )
    .join("");
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8" />
<title>Matrix</title>
<style>
  * { box-sizing: border-box; }
  body { margin: 0; padding: 16px; font-family: system-ui, sans-serif; font-size: 13px; color: #161614; background: #ffffff; }
  table { width: 640px; border-collapse: collapse; table-layout: ${bounce ? "auto" : "fixed"}; }
  th, td { padding: 6px; border-bottom: 1px solid #d4d0c5; text-align: left; }
  td.m, th.m { text-align: center; }
  .wrap { position: relative; display: flex; align-items: center; justify-content: center; gap: 4px; min-height: 20px; white-space: nowrap; }
  .chk { width: 20px; height: 20px; padding: 0; border: 1px solid #64748b; border-radius: 4px; background: #1d4ed8; flex: none; }
  .live { display: inline-flex; align-items: center; height: 15px; padding: 1px 4px; border-radius: 4px; background: #15803d; color: #ffffff; font-size: 10px; line-height: 12px; font-weight: 600; }
  ${bounce ? "" : ".wrap .live { position: absolute; left: calc(50% + 14px); top: 50%; transform: translateY(-50%); }"}
  .item { display: flex; gap: 12px; align-items: flex-start; width: 420px; margin-top: 16px; padding: 8px; border: 1px solid #d4d0c5; border-radius: 8px; }
  .check-row { display: flex; align-items: center; gap: 6px; height: 20px; }
  .check-row .box { width: 16px; height: 16px; padding: 0; border: 1px solid #64748b; border-radius: 4px; background: #ffffff; }
  .slot { display: inline-block; width: 14px; height: 14px; }
  .saving { ${bounce ? "display: block;" : "display: inline-block; width: 14px; height: 14px; overflow: hidden; text-indent: -999px;"} color: #374151; }
  .modal { position: fixed; top: 40px; left: 40px; width: 360px; padding: 16px; background: #ffffff; border: 1px solid #d4d0c5; border-radius: 8px; }
  .modal[hidden] { display: none; }
</style>
</head>
<body>
  <main>
    <h1>Setup</h1>
    <section id="matrix" aria-label="Store matrix">
      <table>
        ${bounce ? "" : '<colgroup><col style="width: 80px" /><col /><col style="width: 98px" /><col style="width: 98px" /><col style="width: 98px" /></colgroup>'}
        <thead><tr><th>Store</th><th>Address</th><th class="m">Pace</th><th class="m">Video</th><th class="m">Vision</th></tr></thead>
        <tbody>${rows}</tbody>
      </table>
    </section>
    <div class="item" data-item="device">
      <span>Shipment device</span>
      <div>
        <label class="check-row"><button type="button" role="checkbox" class="box" id="chk-later" aria-checked="false"></button><span>Pick at the setup call</span><span class="slot"></span></label>
        <label class="check-row"><button type="button" role="checkbox" class="box" id="chk-hand" aria-checked="false"></button><span>Hand-delivered</span><span class="slot"></span></label>
      </div>
    </div>
    <div class="item" id="ship-opts">
      <label class="check-row"><button type="button" role="checkbox" class="box" id="chk-ship" aria-checked="false"></button><span>Ship to store</span></label>
      <input id="ship-addr" aria-label="Address" hidden />
    </div>
    <button type="button" id="mark-live">Mark 4108 live</button>
    <button type="button" id="open-help">Help</button>
  </main>
  <div class="modal" role="dialog" aria-label="Help" hidden><p>Help text</p></div>
  <script>
    document.getElementById("mark-live").addEventListener("click", () => {
      const wrap = document.querySelector('tr[data-key="4108"] td.m:nth-child(4) .wrap');
      const badge = document.createElement("span");
      badge.className = "live";
      badge.textContent = "Live";
      wrap.appendChild(badge);
    });
    document.getElementById("chk-later").addEventListener("click", (e) => {
      e.currentTarget.setAttribute("aria-checked", "true");
      const s = document.createElement("span");
      s.className = "saving";
      s.textContent = "Saving";
      document.querySelector("${bounce ? ".item > div" : ".slot"}").appendChild(s);
    });
    document.getElementById("chk-hand").addEventListener("click", (e) => {
      e.currentTarget.setAttribute("aria-checked", "true");
      ${
        bounce
          ? 'document.querySelector(".item > div").innerHTML = "<span>—</span>";'
          : "e.currentTarget.parentElement.querySelector('.slot').innerHTML = '<span class=\"saving\">Saving</span>';"
      }
    });
    document.getElementById("chk-ship").addEventListener("click", (e) => {
      e.currentTarget.setAttribute("aria-checked", "true");
      document.getElementById("ship-addr").hidden = false;
    });
    document.getElementById("open-help").addEventListener("click", () => {
      document.querySelector(".modal").hidden = false;
    });
  </script>
</body>
</html>`;
}

let tmpDir = "";

beforeAll(() => {
  tmpDir = mkdtempSync(join(tmpdir(), "design-bounce-test-"));
  for (const v of ["bounce", "stable"] as const) {
    writeFileSync(join(tmpDir, `${v}.html`), matrixPage(v), "utf8");
    writeFileSync(
      join(tmpDir, `${v}.toml`),
      `out_dir = "out-${v}"
viewports = ["desktop"]
wait_ms = 20

[[routes]]
name = "matrix"
url = "${v}.html"
capture_default = false

  [[routes.states]]
  name = "mark-live"
  actions = [{ kind = "click", selector = "#mark-live" }]

  [[routes.states]]
  name = "saving"
  actions = [{ kind = "click", selector = "#chk-later" }]

  [[routes.states]]
  name = "collapse"
  actions = [{ kind = "click", selector = "#chk-hand" }]

  [[routes.states]]
  name = "disclose"
  actions = [{ kind = "click", selector = "#chk-ship" }]

  [[routes.states]]
  name = "help-modal"
  actions = [{ kind = "click", selector = "#open-help" }]

  [[routes.states]]
  name = "mark-live-ignored"
  ignore_rules = ["layout/no-column-bounce"]
  actions = [{ kind = "click", selector = "#mark-live" }]
`,
      "utf8",
    );
  }
});

afterAll(() => {
  if (tmpDir) rmSync(tmpDir, { recursive: true, force: true });
});

describe("layout bounce rules", () => {
  test("layout/unstable-table-columns flags an auto-layout matrix with an in-flow Live badge and passes the fixed matrix", async () => {
    const lint = async (v: Variant) => {
      const res = await runCli(
        ["lint", "ui", join(tmpDir, `${v}.html`), "--viewports", "desktop", "--json"],
        tmpDir,
      );
      return UiJsonSchema.parse(JSON.parse(res.stdout)).findings.filter(
        (f) => f.rule === "layout/unstable-table-columns",
      );
    };
    const [bad, good] = await Promise.all([lint("bounce"), lint("stable")]);

    const probe = bad.find((f) =>
      f.message.includes('column "Pace": inline content (e.g. "Live")'),
    );
    expect(probe?.message).toContain("table-layout: auto");
    expect(probe?.message).toContain("in 1 of 3 rows bounces layout");
    expect(probe?.message).toMatch(/controls shift \d+px sideways/);
    const drift = bad.find((f) => f.message.includes("control center X drifts"));
    expect(drift?.message).toContain('column "Pace"');
    expect(Number(drift?.message.match(/drifts (\d+)px/)?.[1])).toBeGreaterThan(2);
    expect(bad.every((f) => (f.fix_hint ?? "").includes("table-layout: fixed"))).toBe(true);

    expect(good).toEqual([]);
  }, 60000);

  test("design audit layout/no-column-bounce catches column, control and checklist bounce across state actions with no false positives", async () => {
    const audit = async (v: Variant) => {
      const res = await runCli(["audit", join(tmpDir, `${v}.toml`), "--json"], tmpDir);
      const runs = AuditJsonSchema.parse(JSON.parse(res.stdout)).runs;
      const bounceOf = (route: string) =>
        (runs.find((r) => r.route === route)?.findings ?? []).filter(
          (f) => f.rule === "layout/no-column-bounce",
        );
      return { runs, bounceOf };
    };
    const [bad, good] = await Promise.all([audit("bounce"), audit("stable")]);

    const live = bad.bounceOf("matrix/mark-live");
    const cols = live.find((f) => f.message.includes("columns bounce"));
    expect(cols?.message).toContain('table "Store | Address | Pace | Video" (table-layout: auto)');
    expect(cols?.message).toMatch(/"Video" width \d+→\d+px \(\+\d+px\)/);
    expect(live.find((f) => f.message.includes("cell controls shift:"))?.message).toMatch(
      /cell controls shift: row "4101" "Pace" x -\d+px; row "4101" "Video" x -\d+px/,
    );
    expect(live.every((f) => f.message.startsWith("[desktop "))).toBe(true);

    const saving = bad.bounceOf("matrix/saving");
    expect(saving.map((f) => f.message)).toEqual([
      expect.stringMatching(
        /control group div\[data-item=device\] bounces with the same controls: height \d+→\d+px/,
      ),
    ]);

    // Saving unmounts both checkboxes and collapses the row (H30-1a).
    expect(bad.bounceOf("matrix/collapse").map((f) => f.message)).toEqual([
      expect.stringMatching(
        /control group div\[data-item=device\] collapses \d+→\d+px: 2 control\(s\) unmounted, including every toggle \(button:chk-later, button:chk-hand\)/,
      ),
    ]);
    // Progressive disclosure keeps the clicked checkbox and adds a field: no finding.
    expect(bad.bounceOf("matrix/disclose")).toEqual([]);
    // Opening an unrelated modal leaves the table and rows still: no finding.
    expect(bad.bounceOf("matrix/help-modal")).toEqual([]);
    // ignore_rules on the state removes the rule and records it.
    expect(bad.bounceOf("matrix/mark-live-ignored")).toEqual([]);
    expect(bad.runs.find((r) => r.route === "matrix/mark-live-ignored")?.ignored_rules).toContain(
      "layout/no-column-bounce",
    );

    for (const run of good.runs) {
      expect(run.findings.filter((f) => f.rule === "layout/no-column-bounce")).toEqual([]);
    }
  }, 90000);
});
