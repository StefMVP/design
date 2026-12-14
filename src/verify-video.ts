import { rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Browser, Frame, Response as PlaywrightResponse } from "playwright-core";
import { z } from "zod";
import { launchChromium } from "./browser.ts";

export interface CookiePair {
  readonly name: string;
  readonly value: string;
}

export interface VerifyVideoOptions {
  readonly urls: readonly string[];
  readonly timeoutMs?: number;
  readonly cookies?: readonly CookiePair[];
  readonly skipPlayback?: boolean;
}

export interface VideoCheckSummary {
  readonly id: string;
  readonly frameUrl: string;
  readonly src: string;
  readonly resolvedSrc: string;
  readonly durationSec: number | null;
  readonly dimensions: string | null;
  readonly failures: readonly string[];
  readonly warnings: readonly string[];
}

export interface UrlVerifyVideoResult {
  readonly url: string;
  readonly videoCount: number;
  readonly videos: readonly VideoCheckSummary[];
  readonly failures: readonly string[];
  readonly warnings: readonly string[];
}

export interface VerifyVideoResult {
  readonly ok: boolean;
  readonly results: readonly UrlVerifyVideoResult[];
  readonly failures: readonly string[];
  readonly warnings: readonly string[];
}

const IOS_AUDIO_CODECS = new Set(["aac", "mp3", "alac"]);
const DEFAULT_TIMEOUT_MS = 30_000;

const FfprobeStreamSchema = z.object({
  codec_type: z.string().optional(),
  codec_name: z.string().optional(),
  profile: z.string().optional(),
  level: z.number().optional(),
  pix_fmt: z.string().optional(),
  codec_tag_string: z.string().optional(),
});

const FfprobeOutputSchema = z.object({
  format: z
    .object({
      format_name: z.string().optional(),
    })
    .optional(),
  streams: z.array(FfprobeStreamSchema).default([]),
});

interface VideoDomProbe {
  readonly id: string;
  readonly attrSrc: string;
  readonly resolvedSrc: string;
  readonly uriKind: "http" | "forbidden" | "other";
  readonly missingAttrs: readonly ("controls" | "playsinline")[];
  readonly speedCheck: "none" | "ok" | "broken";
  readonly readyState: number;
  readonly videoWidth: number;
  readonly videoHeight: number;
  readonly duration: number | null;
  readonly errorCode: number | null;
  readonly errorMessage: string | null;
  readonly playbackState: "skipped" | "advanced" | "stalled" | "error";
  readonly playErr: string | null;
}

interface NetVideoEntry {
  readonly httpCode: number;
  readonly url: string;
  readonly contentType: string;
  readonly contentRange: string;
  readonly acceptRanges: string;
}

export function parseCookieArg(raw: string): CookiePair {
  const eqIdx = raw.indexOf("=");
  if (eqIdx <= 0) {
    throw new Error(`Invalid --cookie '${raw}'. Expected NAME=VALUE.`);
  }
  const name = raw.slice(0, eqIdx).trim();
  const value = raw.slice(eqIdx + 1);
  if (!name) {
    throw new Error(`Invalid --cookie '${raw}'. Cookie name cannot be empty.`);
  }
  return { name, value };
}

export function classifyVideoSrc(
  attrSrc: string,
  resolvedSrc: string,
): "http" | "forbidden" | "other" {
  const lowerAttr = attrSrc.trim().toLowerCase();
  const lowerResolved = resolvedSrc.trim().toLowerCase();
  if (
    lowerAttr.startsWith("data:") ||
    lowerAttr.startsWith("blob:") ||
    lowerAttr.startsWith("file:") ||
    lowerResolved.startsWith("data:") ||
    lowerResolved.startsWith("blob:") ||
    lowerResolved.startsWith("file:")
  ) {
    return "forbidden";
  }
  if (/^https?:\/\//i.test(resolvedSrc.trim())) {
    return "http";
  }
  return "other";
}

export function validateHeadResponse(input: {
  readonly httpCode: number;
  readonly headers: Headers;
}): { readonly contentLength: number; readonly issues: readonly string[] } {
  const issues: string[] = [];
  const headAR = input.headers.get("accept-ranges");
  const headCT = (input.headers.get("content-type") ?? "").toLowerCase();
  const headCE = input.headers.get("content-encoding");
  const headCSP = input.headers.get("content-security-policy");
  const headCL = Number(input.headers.get("content-length") ?? "0");

  if (input.httpCode !== 200) {
    issues.push(`HEAD status=${input.httpCode} (expected 200)`);
  }
  if (headAR !== "bytes") {
    issues.push(`HEAD accept-ranges=${JSON.stringify(headAR)} (expected single "bytes")`);
  }
  if (!headCT.startsWith("video/mp4") && !headCT.startsWith("video/quicktime")) {
    issues.push(
      `HEAD content-type=${JSON.stringify(headCT)} (iOS AVPlayer expects video/mp4 or video/quicktime)`,
    );
  }
  if (headCE) {
    issues.push(`HEAD content-encoding=${headCE} (must not compress video)`);
  }
  if (headCSP) {
    issues.push(`HEAD sent content-security-policy=${headCSP}`);
  }
  if (!Number.isFinite(headCL) || headCL <= 0) {
    issues.push(`HEAD invalid content-length=${headCL}`);
  }

  return { contentLength: Number.isFinite(headCL) ? headCL : 0, issues };
}

export function validateProbeResponse(input: {
  readonly httpCode: number;
  readonly headers: Headers;
  readonly byteLength: number;
}): { readonly totalBytes: number | null; readonly issues: readonly string[] } {
  const issues: string[] = [];
  const probeCR = input.headers.get("content-range") ?? "";
  const probeAR = input.headers.get("accept-ranges");
  const probeCE = input.headers.get("content-encoding");
  const probeCSP = input.headers.get("content-security-policy");

  if (input.httpCode !== 206) {
    issues.push(`GET Range:bytes=0-1 status=${input.httpCode} (expected 206)`);
  }
  if (probeAR !== "bytes") {
    issues.push(`GET Range:bytes=0-1 accept-ranges=${JSON.stringify(probeAR)}`);
  }
  if (probeCE) {
    issues.push(`GET Range:bytes=0-1 compressed with ${probeCE}`);
  }
  if (probeCSP) {
    issues.push(`GET Range:bytes=0-1 sent content-security-policy=${probeCSP}`);
  }
  const crMatch = probeCR.match(/^bytes 0-1\/(\d+)$/);
  if (!crMatch?.[1]) {
    issues.push(`GET Range:bytes=0-1 invalid content-range=${JSON.stringify(probeCR)}`);
  }
  if (input.byteLength !== 2) {
    issues.push(`GET Range:bytes=0-1 returned ${input.byteLength} bytes (expected 2)`);
  }

  const totalBytes = crMatch?.[1] ? Number(crMatch[1]) : null;
  return { totalBytes, issues };
}

export function validateTailResponse(input: {
  readonly httpCode: number;
  readonly byteLength: number;
  readonly expectedLength: number;
}): readonly string[] {
  if (input.httpCode !== 206 || input.byteLength !== input.expectedLength) {
    return [
      `tail seek Range status=${input.httpCode} len=${input.byteLength} (expected 206 len=${input.expectedLength})`,
    ];
  }
  return [];
}

export function validateOobResponse(httpCode: number): readonly string[] {
  if (httpCode !== 416) {
    return [`OOB Range status=${httpCode} (expected 416)`];
  }
  return [];
}

export function checkMp4Faststart(bytes: Uint8Array): {
  readonly moovOffset: number | null;
  readonly mdatOffset: number | null;
  readonly issue: string | null;
} {
  if (bytes.length < 8) {
    return {
      moovOffset: null,
      mdatOffset: null,
      issue: "MP4 buffer too small to contain ISO BMFF boxes",
    };
  }

  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let offset = 0;
  let moovOffset: number | null = null;
  let mdatOffset: number | null = null;

  while (offset + 8 <= bytes.length) {
    const rawSize = view.getUint32(offset, false);
    const boxType = String.fromCharCode(
      bytes[offset + 4] ?? 0,
      bytes[offset + 5] ?? 0,
      bytes[offset + 6] ?? 0,
      bytes[offset + 7] ?? 0,
    );

    let boxSize: number;
    if (rawSize === 0) {
      boxSize = bytes.length - offset;
    } else if (rawSize === 1) {
      if (offset + 16 > bytes.length) break;
      const hi = view.getUint32(offset + 8, false);
      const lo = view.getUint32(offset + 12, false);
      boxSize = hi * 2 ** 32 + lo;
      if (boxSize < 16) break;
    } else if (rawSize < 8) {
      break;
    } else {
      boxSize = rawSize;
    }

    if (boxType === "moov" && moovOffset === null) {
      moovOffset = offset;
    } else if (boxType === "mdat" && mdatOffset === null) {
      mdatOffset = offset;
    }

    if (offset + boxSize > bytes.length) break;
    offset += boxSize;
  }

  if (moovOffset === null) {
    return { moovOffset, mdatOffset, issue: "MP4 missing top-level moov atom" };
  }
  if (mdatOffset !== null && moovOffset > mdatOffset) {
    return {
      moovOffset,
      mdatOffset,
      issue: `MP4 moov atom (offset ${moovOffset}) appears after mdat (offset ${mdatOffset}); re-mux with -movflags +faststart for iOS Safari`,
    };
  }
  return { moovOffset, mdatOffset, issue: null };
}

export function validateFfprobeJson(raw: unknown): readonly string[] {
  const parsed = FfprobeOutputSchema.safeParse(raw);
  if (!parsed.success) {
    return ["ffprobe returned unexpected JSON structure"];
  }
  const issues: string[] = [];
  const fmt = parsed.data.format?.format_name ?? "";
  if (!fmt.includes("mp4") && !fmt.includes("mov")) {
    issues.push(`container format=${JSON.stringify(fmt)} is not MP4/MOV`);
  }

  const videoStream = parsed.data.streams.find((s) => s.codec_type === "video");
  if (!videoStream) {
    issues.push("no video stream found in container");
    return issues;
  }

  if (videoStream.codec_name === "h264") {
    if (videoStream.pix_fmt !== "yuv420p") {
      issues.push(`H.264 pix_fmt=${videoStream.pix_fmt ?? "unknown"} (iOS requires yuv420p)`);
    }
    if (typeof videoStream.level === "number" && videoStream.level > 52) {
      issues.push(`H.264 level=${videoStream.level} exceeds iOS hardware limit`);
    }
  } else if (videoStream.codec_name === "hevc") {
    if (videoStream.codec_tag_string !== "hvc1") {
      issues.push(
        `HEVC tag=${videoStream.codec_tag_string ?? "unknown"} (iOS Safari requires hvc1, not hev1)`,
      );
    }
  } else {
    issues.push(
      `video codec=${videoStream.codec_name ?? "unknown"} is not H.264/HEVC for iOS Safari`,
    );
  }

  const audioStream = parsed.data.streams.find((s) => s.codec_type === "audio");
  if (audioStream && !IOS_AUDIO_CODECS.has(audioStream.codec_name ?? "")) {
    issues.push(
      `audio codec=${audioStream.codec_name ?? "unknown"} is not iOS Safari compatible (expected aac)`,
    );
  }

  return issues;
}

function buildCookieHeader(cookies: readonly CookiePair[]): string | undefined {
  if (cookies.length === 0) return undefined;
  return cookies.map((c) => `${c.name}=${c.value}`).join("; ");
}

export async function checkAvPlayerWire(
  videoUrl: string,
  options?: { readonly cookieHeader?: string; readonly timeoutMs?: number },
): Promise<{ readonly totalBytes: number; readonly issues: readonly string[] }> {
  const issues: string[] = [];
  const baseHeaders: Record<string, string> = {};
  if (options?.cookieHeader) {
    baseHeaders.Cookie = options.cookieHeader;
  }
  const signal = AbortSignal.timeout(options?.timeoutMs ?? DEFAULT_TIMEOUT_MS);

  const head = await fetch(videoUrl, { method: "HEAD", headers: baseHeaders, signal });
  const headCheck = validateHeadResponse({ httpCode: head.status, headers: head.headers });
  issues.push(...headCheck.issues);

  const probe = await fetch(videoUrl, {
    method: "GET",
    headers: {
      ...baseHeaders,
      Range: "bytes=0-1",
      "Accept-Encoding": "gzip, deflate, br",
    },
    signal,
  });
  const probeBytes = new Uint8Array(await probe.arrayBuffer());
  const probeCheck = validateProbeResponse({
    httpCode: probe.status,
    headers: probe.headers,
    byteLength: probeBytes.length,
  });
  issues.push(...probeCheck.issues);

  const total = probeCheck.totalBytes ?? headCheck.contentLength;
  if (Number.isFinite(total) && total > 16) {
    const tailStart = total - 8;
    const tail = await fetch(videoUrl, {
      method: "GET",
      headers: { ...baseHeaders, Range: `bytes=${tailStart}-${total - 1}` },
      signal,
    });
    const tailBytes = new Uint8Array(await tail.arrayBuffer());
    issues.push(
      ...validateTailResponse({
        httpCode: tail.status,
        byteLength: tailBytes.length,
        expectedLength: 8,
      }),
    );

    const oob = await fetch(videoUrl, {
      method: "GET",
      headers: { ...baseHeaders, Range: `bytes=${total + 100}-${total + 200}` },
      signal,
    });
    issues.push(...validateOobResponse(oob.status));
  }

  return { totalBytes: total, issues };
}

export async function checkIosMediaContainer(
  videoUrl: string,
  options?: { readonly cookieHeader?: string; readonly timeoutMs?: number },
): Promise<{ readonly issues: readonly string[]; readonly warnings: readonly string[] }> {
  const issues: string[] = [];
  const warnings: string[] = [];
  const headers: Record<string, string> = {};
  if (options?.cookieHeader) {
    headers.Cookie = options.cookieHeader;
  }
  const signal = AbortSignal.timeout(options?.timeoutMs ?? DEFAULT_TIMEOUT_MS);
  const res = await fetch(videoUrl, { headers, signal });
  if (!res.ok) {
    return { issues: [`codec check fetch failed with HTTP ${res.status}`], warnings };
  }
  const bytes = new Uint8Array(await res.arrayBuffer());

  const faststart = checkMp4Faststart(bytes);
  if (faststart.issue) {
    // Non-faststart MP4s still play on iOS via tail Range 206 seeks; warn here and enforce strictly at creation time in av-lint.
    warnings.push(faststart.issue);
  }

  if (!Bun.which("ffprobe")) {
    return { issues, warnings };
  }

  const tmpFile = join(tmpdir(), `design-vid-verify-${process.pid}-${crypto.randomUUID()}.mp4`);
  try {
    writeFileSync(tmpFile, bytes);
    const proc = Bun.spawn(
      [
        "ffprobe",
        "-v",
        "error",
        "-show_entries",
        "format=format_name:stream=codec_type,codec_name,profile,level,pix_fmt,codec_tag_string",
        "-of",
        "json",
        tmpFile,
      ],
      { stdout: "pipe", stderr: "pipe" },
    );
    const [out, err, code] = await Promise.all([
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
      proc.exited,
    ]);
    if (code !== 0) {
      issues.push(`ffprobe failed (exit ${code}): ${err.trim().slice(0, 200)}`);
      return { issues, warnings };
    }
    let parsedJson: unknown;
    try {
      parsedJson = JSON.parse(out);
    } catch {
      issues.push("ffprobe emitted invalid JSON");
      return { issues, warnings };
    }
    issues.push(...validateFfprobeJson(parsedJson));
  } finally {
    rmSync(tmpFile, { force: true });
  }
  return { issues, warnings };
}

async function probeVideosInFrame(
  frame: Frame,
  skipPlayback: boolean,
  decodeTimeoutMs: number,
): Promise<readonly VideoDomProbe[]> {
  return frame.evaluate(
    async (cfg: { skipPlayback: boolean; decodeTimeoutMs: number }): Promise<VideoDomProbe[]> => {
      const els = Array.from(document.querySelectorAll("video"));
      const results: VideoDomProbe[] = [];
      for (const v of els) {
        const attrSrc =
          v.getAttribute("src") ?? v.querySelector("source")?.getAttribute("src") ?? "";
        const resolvedSrc = v.currentSrc || v.src || "";
        const lowerAttr = attrSrc.trim().toLowerCase();
        const lowerResolved = resolvedSrc.trim().toLowerCase();
        const isForbidden =
          lowerAttr.startsWith("data:") ||
          lowerAttr.startsWith("blob:") ||
          lowerAttr.startsWith("file:") ||
          lowerResolved.startsWith("data:") ||
          lowerResolved.startsWith("blob:") ||
          lowerResolved.startsWith("file:");
        const uriKind: "http" | "forbidden" | "other" = isForbidden
          ? "forbidden"
          : /^https?:\/\//i.test(resolvedSrc.trim())
            ? "http"
            : "other";

        const missingAttrs: ("controls" | "playsinline")[] = [];
        if (!v.hasAttribute("controls")) missingAttrs.push("controls");
        if (!v.hasAttribute("playsinline")) missingAttrs.push("playsinline");

        let playbackState: "skipped" | "advanced" | "stalled" | "error" = "skipped";
        let playErr: string | null = null;

        if (!cfg.skipPlayback) {
          v.muted = true;
          v.preload = "auto";
          try {
            v.load();
          } catch {}

          await new Promise<void>((done) => {
            if (v.readyState >= 2 || v.error) return done();
            const finish = () => {
              v.removeEventListener("loadeddata", finish);
              v.removeEventListener("canplay", finish);
              v.removeEventListener("error", finish);
              done();
            };
            v.addEventListener("loadeddata", finish, { once: true });
            v.addEventListener("canplay", finish, { once: true });
            v.addEventListener("error", finish, { once: true });
            setTimeout(finish, cfg.decodeTimeoutMs);
          });

          try {
            await v.play();
            const t0 = v.currentTime;
            await new Promise((r) => setTimeout(r, 350));
            playbackState = v.currentTime > t0 ? "advanced" : "stalled";
            v.pause();
          } catch (e) {
            playbackState = "error";
            playErr = String(e);
          }
        }

        let speedCheck: "none" | "ok" | "broken" = "none";
        const sel = v.id
          ? document.querySelector<HTMLSelectElement>(`select[data-video-speed="${v.id}"]`)
          : null;
        if (sel) {
          sel.value = "1.5";
          sel.dispatchEvent(new Event("change", { bubbles: true }));
          speedCheck = Math.abs(v.playbackRate - 1.5) < 0.01 ? "ok" : "broken";
          sel.value = "1";
          sel.dispatchEvent(new Event("change", { bubbles: true }));
        }

        results.push({
          id: v.id || "(unnamed)",
          attrSrc: attrSrc.slice(0, 120),
          resolvedSrc: resolvedSrc.slice(0, 240),
          uriKind,
          missingAttrs,
          speedCheck,
          readyState: v.readyState,
          videoWidth: v.videoWidth,
          videoHeight: v.videoHeight,
          duration: Number.isFinite(v.duration) ? Number(v.duration.toFixed(2)) : null,
          errorCode: v.error ? v.error.code : null,
          errorMessage: v.error ? v.error.message : null,
          playbackState,
          playErr,
        });
      }
      return results;
    },
    { skipPlayback, decodeTimeoutMs },
  );
}

async function verifySingleUrl(
  browser: Browser,
  url: string,
  options: {
    readonly timeoutMs: number;
    readonly cookies: readonly CookiePair[];
    readonly skipPlayback: boolean;
  },
): Promise<UrlVerifyVideoResult> {
  const failures: string[] = [];
  const warnings: string[] = [];
  const videoSummaries: VideoCheckSummary[] = [];
  const context = await browser.newContext({
    viewport: { width: 393, height: 852 },
    isMobile: true,
    hasTouch: true,
  });

  try {
    if (options.cookies.length > 0) {
      await context.addCookies(
        options.cookies.map((c) => ({
          name: c.name,
          value: c.value,
          url,
        })),
      );
    }

    const page = await context.newPage();
    const netLog: NetVideoEntry[] = [];
    const pageErrors: string[] = [];

    page.on("response", (res: PlaywrightResponse) => {
      const hdrs = res.headers();
      const ct = hdrs["content-type"] ?? "";
      if (ct.startsWith("video/") || /\.(mp4|webm|mov|ogv)(\?|$)/i.test(res.url())) {
        netLog.push({
          httpCode: res.status(),
          url: res.url(),
          contentType: ct,
          contentRange: hdrs["content-range"] ?? "",
          acceptRanges: hdrs["accept-ranges"] ?? "",
        });
      }
    });
    page.on("pageerror", (err) => pageErrors.push(String(err)));

    await page.goto(url, { waitUntil: "domcontentloaded", timeout: options.timeoutMs });

    const pollDeadline = Date.now() + Math.min(options.timeoutMs, 15_000);
    let framesWithVideos: Frame[] = [];
    while (Date.now() < pollDeadline) {
      const found: Frame[] = [];
      for (const frame of page.frames()) {
        if (frame !== page.mainFrame() && (!frame.url() || frame.url() === "about:blank")) {
          continue;
        }
        const state = await frame
          .evaluate(() => ({
            ready: document.readyState,
            videos: document.querySelectorAll("video").length,
          }))
          .catch(() => ({ ready: "loading", videos: 0 }));
        if (state.ready === "complete" && state.videos > 0) {
          found.push(frame);
        }
      }
      if (found.length > 0) {
        framesWithVideos = found;
        break;
      }
      await Bun.sleep(200);
    }

    const iframeChecks = await page.evaluate(() =>
      Array.from(document.querySelectorAll("iframe")).map((f) => ({
        src: f.getAttribute("src") ?? "",
        allowfullscreen: f.hasAttribute("allowfullscreen"),
      })),
    );
    const hasIframeVideos = framesWithVideos.some((f) => f !== page.mainFrame());
    if (hasIframeVideos) {
      for (const iframe of iframeChecks) {
        if (!iframe.allowfullscreen) {
          failures.push(
            `${url}: report <iframe> (${iframe.src || "inline"}) missing allowfullscreen attribute`,
          );
        }
      }
    }

    if (framesWithVideos.length === 0) {
      failures.push(`${url}: no <video> elements found on page or inside iframes`);
      return { url, videoCount: 0, videos: [], failures, warnings };
    }

    const cookieHeader = buildCookieHeader(options.cookies);
    const checkedUrls = new Set<string>();
    const decodeTimeoutMs = Math.min(options.timeoutMs, 8_000);

    for (const frame of framesWithVideos) {
      const probes = await probeVideosInFrame(frame, options.skipPlayback, decodeTimeoutMs);
      for (const v of probes) {
        const tag = `${url} [${v.id}]`;
        const videoFailures: string[] = [];
        const videoWarnings: string[] = [];

        if (v.uriKind === "forbidden") {
          videoFailures.push(
            `${tag}: forbidden non-HTTP src (${v.attrSrc.slice(0, 48)}) — iOS Safari AVPlayer refuses data:/blob:/file: video URIs`,
          );
        }
        for (const attr of v.missingAttrs) {
          videoFailures.push(`${tag}: missing ${attr} attribute`);
        }
        if (v.speedCheck === "broken") {
          videoFailures.push(`${tag}: speed selector did not update playbackRate`);
        }

        if (!options.skipPlayback) {
          if (v.errorCode !== null) {
            videoFailures.push(`${tag}: media error code=${v.errorCode} (${v.errorMessage ?? ""})`);
          }
          if (
            v.readyState < 2 ||
            v.videoWidth <= 0 ||
            v.videoHeight <= 0 ||
            !v.duration ||
            v.duration <= 0
          ) {
            videoFailures.push(
              `${tag}: video failed to decode (readyState=${v.readyState}, ${v.videoWidth}x${v.videoHeight}, dur=${v.duration})`,
            );
          }
          if (v.playbackState !== "advanced") {
            videoFailures.push(
              `${tag}: playback did not advance (state=${v.playbackState}, playErr=${v.playErr})`,
            );
          }
        }

        if (v.uriKind === "http") {
          if (!options.skipPlayback) {
            const has206 = netLog.some((n) => n.url === v.resolvedSrc && n.httpCode === 206);
            if (!has206) {
              videoFailures.push(
                `${tag}: browser did not receive any HTTP 206 Partial Content response for ${v.resolvedSrc}`,
              );
            }
          }
          if (!checkedUrls.has(v.resolvedSrc)) {
            checkedUrls.add(v.resolvedSrc);
            const wire = await checkAvPlayerWire(v.resolvedSrc, {
              cookieHeader,
              timeoutMs: options.timeoutMs,
            });
            for (const issue of wire.issues) {
              videoFailures.push(`${tag} wire: ${issue}`);
            }
            const container = await checkIosMediaContainer(v.resolvedSrc, {
              cookieHeader,
              timeoutMs: options.timeoutMs,
            });
            for (const issue of container.issues) {
              videoFailures.push(`${tag} codec: ${issue}`);
            }
            for (const warn of container.warnings) {
              videoWarnings.push(`${tag} warn: ${warn}`);
            }
          }
        }

        failures.push(...videoFailures);
        warnings.push(...videoWarnings);
        videoSummaries.push({
          id: v.id,
          frameUrl: frame.url(),
          src: v.attrSrc,
          resolvedSrc: v.resolvedSrc,
          durationSec: v.duration,
          dimensions:
            v.videoWidth > 0 && v.videoHeight > 0 ? `${v.videoWidth}x${v.videoHeight}` : null,
          failures: videoFailures,
          warnings: videoWarnings,
        });
      }
    }

    if (pageErrors.length > 0) {
      failures.push(`${url}: page errors: ${pageErrors.join("; ")}`);
    }

    return {
      url,
      videoCount: videoSummaries.length,
      videos: videoSummaries,
      failures,
      warnings,
    };
  } finally {
    await context.close();
  }
}

export async function verifyVideoUrls(options: VerifyVideoOptions): Promise<VerifyVideoResult> {
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const cookies = options.cookies ?? [];
  const skipPlayback = options.skipPlayback ?? false;

  const browser = await launchChromium();
  const results: UrlVerifyVideoResult[] = [];
  const allFailures: string[] = [];
  const allWarnings: string[] = [];

  try {
    for (const url of options.urls) {
      const res = await verifySingleUrl(browser, url, { timeoutMs, cookies, skipPlayback });
      results.push(res);
      allFailures.push(...res.failures);
      allWarnings.push(...res.warnings);
    }
  } finally {
    await browser.close();
  }

  return {
    ok: allFailures.length === 0,
    results,
    failures: allFailures,
    warnings: allWarnings,
  };
}

export function formatVerifyVideoText(result: VerifyVideoResult): string {
  const lines: string[] = [];
  for (const r of result.results) {
    const label = `${r.videoCount} video${r.videoCount === 1 ? "" : "s"}`;
    if (r.failures.length === 0) {
      const warnSuffix = r.warnings.length > 0 ? `, ${r.warnings.length} warning(s)` : "";
      lines.push(`PASS ${r.url} (${label}, iOS AVPlayer wire + codec verified${warnSuffix})`);
      for (const w of r.warnings) {
        lines.push(`  WARN ${w}`);
      }
    } else {
      lines.push(`FAIL ${r.url} (${r.failures.length} failure(s))`);
      for (const f of r.failures) {
        lines.push(`  - ${f}`);
      }
      for (const w of r.warnings) {
        lines.push(`  WARN ${w}`);
      }
    }
  }
  return `${lines.join("\n")}\n`;
}
