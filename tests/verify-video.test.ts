import { describe, expect, test } from "bun:test";
import { parseArgs } from "../src/cli.ts";
import {
  checkMp4Faststart,
  classifyVideoSrc,
  parseCookieArg,
  validateFfprobeJson,
  validateHeadResponse,
  validateOobResponse,
  validateProbeResponse,
  validateTailResponse,
} from "../src/verify-video.ts";

function buildMp4Box(type: string, payloadSize: number, use64Bit = false): Uint8Array {
  const headerSize = use64Bit ? 16 : 8;
  const totalSize = headerSize + payloadSize;
  const buf = new Uint8Array(totalSize);
  const view = new DataView(buf.buffer);
  if (use64Bit) {
    view.setUint32(0, 1, false);
    view.setUint32(8, Math.floor(totalSize / 2 ** 32), false);
    view.setUint32(12, totalSize >>> 0, false);
  } else {
    view.setUint32(0, totalSize, false);
  }
  for (let i = 0; i < 4; i += 1) {
    buf[4 + i] = type.charCodeAt(i);
  }
  return buf;
}

function concatBytes(...chunks: Uint8Array[]): Uint8Array {
  const total = chunks.reduce((sum, c) => sum + c.length, 0);
  const out = new Uint8Array(total);
  let offset = 0;
  for (const c of chunks) {
    out.set(c, offset);
    offset += c.length;
  }
  return out;
}

describe("verify-video CLI arg parsing", () => {
  test("parses URLs, flags, timeout, skip-playback, and multiple cookies", () => {
    const cmd = parseArgs([
      "verify-video",
      "http://127.0.0.1:7795/reports?r=abc",
      "https://example.com/view",
      "--json",
      "--timeout-ms",
      "15000",
      "--cookie",
      "session=tok123",
      "--cookie",
      "theme=light=1",
      "--skip-playback",
    ]);
    expect(cmd).toEqual({
      kind: "verify-video",
      urls: ["http://127.0.0.1:7795/reports?r=abc", "https://example.com/view"],
      timeoutMs: 15000,
      cookies: [
        { name: "session", value: "tok123" },
        { name: "theme", value: "light=1" },
      ],
      skipPlayback: true,
      json: true,
    });
  });

  test("rejects missing URLs, invalid cookie, and invalid timeout", () => {
    expect(() => parseArgs(["verify-video", "--json"])).toThrow("Usage: design verify-video");
    expect(() => parseArgs(["verify-video", "http://127.0.0.1", "--cookie", "badcookie"])).toThrow(
      "Invalid --cookie",
    );
    expect(() => parseArgs(["verify-video", "http://127.0.0.1", "--timeout-ms", "0"])).toThrow(
      "Invalid integer",
    );
  });

  test("parseCookieArg parses name=value pairs and rejects malformed input", () => {
    expect(parseCookieArg("sid=abc=def")).toEqual({ name: "sid", value: "abc=def" });
    expect(() => parseCookieArg("novalue")).toThrow("Invalid --cookie");
    expect(() => parseCookieArg("=val")).toThrow("Invalid --cookie");
  });
});

describe("verify-video HTTP wire contract helpers", () => {
  test("classifyVideoSrc flags data/blob/file URIs as forbidden", () => {
    expect(classifyVideoSrc("data:video/mp4;base64,AA", "data:video/mp4;base64,AA")).toBe(
      "forbidden",
    );
    expect(classifyVideoSrc("blob:http://localhost/1", "blob:http://localhost/1")).toBe(
      "forbidden",
    );
    expect(classifyVideoSrc("file:///tmp/demo.mp4", "file:///tmp/demo.mp4")).toBe("forbidden");
    expect(classifyVideoSrc("media/clip.mp4", "http://127.0.0.1:7795/media/clip.mp4")).toBe("http");
    expect(classifyVideoSrc("", "")).toBe("other");
  });

  test("validateHeadResponse accepts clean iOS AVPlayer HEAD headers", () => {
    const headers = new Headers({
      "accept-ranges": "bytes",
      "content-type": "video/mp4",
      "content-length": "1048576",
    });
    const res = validateHeadResponse({ httpCode: 200, headers });
    expect(res.issues).toEqual([]);
    expect(res.contentLength).toBe(1048576);
  });

  test("validateHeadResponse rejects duplicate accept-ranges, compression, CSP, and wrong MIME", () => {
    const headers = new Headers({
      "accept-ranges": "bytes, bytes",
      "content-type": "video/webm",
      "content-encoding": "gzip",
      "content-security-policy": "sandbox allow-scripts",
      "content-length": "0",
    });
    const res = validateHeadResponse({ httpCode: 500, headers });
    expect(res.issues.length).toBe(6);
    expect(res.issues.some((i) => i.includes("accept-ranges"))).toBe(true);
    expect(res.issues.some((i) => i.includes("content-encoding"))).toBe(true);
    expect(res.issues.some((i) => i.includes("content-security-policy"))).toBe(true);
  });

  test("validateProbeResponse checks 206, bytes 0-1/N, and exact 2-byte body", () => {
    const okHeaders = new Headers({
      "accept-ranges": "bytes",
      "content-range": "bytes 0-1/4096",
    });
    const ok = validateProbeResponse({ httpCode: 206, headers: okHeaders, byteLength: 2 });
    expect(ok.issues).toEqual([]);
    expect(ok.totalBytes).toBe(4096);

    const badHeaders = new Headers({
      "accept-ranges": "none",
      "content-range": "bytes 0-4095/4096",
      "content-encoding": "br",
    });
    const bad = validateProbeResponse({ httpCode: 200, headers: badHeaders, byteLength: 4096 });
    expect(bad.totalBytes).toBeNull();
    expect(bad.issues.length).toBe(5);
  });

  test("validateTailResponse and validateOobResponse check 206 tail and 416 OOB", () => {
    expect(validateTailResponse({ httpCode: 206, byteLength: 8, expectedLength: 8 })).toEqual([]);
    expect(validateTailResponse({ httpCode: 200, byteLength: 8, expectedLength: 8 }).length).toBe(
      1,
    );
    expect(validateOobResponse(416)).toEqual([]);
    expect(validateOobResponse(200).length).toBe(1);
  });
});

describe("verify-video codec and faststart helpers", () => {
  test("checkMp4Faststart passes when moov precedes mdat (including 64-bit box size)", () => {
    const fast = concatBytes(
      buildMp4Box("ftyp", 16),
      buildMp4Box("moov", 24),
      buildMp4Box("mdat", 64, true),
    );
    const res = checkMp4Faststart(fast);
    expect(res.issue).toBeNull();
    expect(res.moovOffset).toBe(24);
    expect(res.mdatOffset).toBe(56);
  });

  test("checkMp4Faststart fails when moov appears after mdat or is missing", () => {
    const slow = concatBytes(
      buildMp4Box("ftyp", 16),
      buildMp4Box("mdat", 64),
      buildMp4Box("moov", 24),
    );
    const slowRes = checkMp4Faststart(slow);
    expect(slowRes.issue).toContain("faststart");

    const noMoov = concatBytes(buildMp4Box("ftyp", 16), buildMp4Box("mdat", 32));
    expect(checkMp4Faststart(noMoov).issue).toContain("missing top-level moov");
  });

  test("validateFfprobeJson accepts H.264 yuv420p + AAC and HEVC hvc1", () => {
    expect(
      validateFfprobeJson({
        format: { format_name: "mov,mp4,m4a,3gp,3g2,mj2" },
        streams: [
          { codec_type: "video", codec_name: "h264", pix_fmt: "yuv420p", level: 41 },
          { codec_type: "audio", codec_name: "aac" },
        ],
      }),
    ).toEqual([]);

    expect(
      validateFfprobeJson({
        format: { format_name: "mp4" },
        streams: [
          { codec_type: "video", codec_name: "hevc", codec_tag_string: "hvc1" },
          { codec_type: "audio", codec_name: "aac" },
        ],
      }),
    ).toEqual([]);
  });

  test("validateFfprobeJson rejects non-yuv420p H.264, hev1 HEVC, VP9/WebM, and unsupported audio", () => {
    const h264Bad = validateFfprobeJson({
      format: { format_name: "mp4" },
      streams: [
        { codec_type: "video", codec_name: "h264", pix_fmt: "yuv444p", level: 60 },
        { codec_type: "audio", codec_name: "vorbis" },
      ],
    });
    expect(h264Bad.some((i) => i.includes("yuv420p"))).toBe(true);
    expect(h264Bad.some((i) => i.includes("level=60"))).toBe(true);
    expect(h264Bad.some((i) => i.includes("vorbis"))).toBe(true);

    const hevcBad = validateFfprobeJson({
      format: { format_name: "mp4" },
      streams: [{ codec_type: "video", codec_name: "hevc", codec_tag_string: "hev1" }],
    });
    expect(hevcBad.some((i) => i.includes("hvc1"))).toBe(true);

    const webmBad = validateFfprobeJson({
      format: { format_name: "matroska,webm" },
      streams: [{ codec_type: "video", codec_name: "vp9" }],
    });
    expect(webmBad.some((i) => i.includes("not MP4/MOV"))).toBe(true);
    expect(webmBad.some((i) => i.includes("not H.264/HEVC"))).toBe(true);
  });
});
