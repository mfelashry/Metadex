import { describe, expect, it } from "vitest";

import {
  classifyPayload,
  detectFormat,
  formatExifDate,
  inspectContainer,
  sniffImage,
} from "@/components/evidex/analyzeImage";
import { reportFromAnalysis, suspicionLevel } from "@/lib/scan-report";
import type { ImageAnalysis } from "@/components/evidex/analyzeImage";

function tiffWithMakeAndDate() {
  const make = new TextEncoder().encode("Canon\0");
  const when = new TextEncoder().encode("2026:10:15 16:42:00\0");
  const stringOffset = 38;
  const bytes = new Uint8Array(stringOffset + make.length + when.length);
  const view = new DataView(bytes.buffer);
  bytes[0] = 0x49;
  bytes[1] = 0x49;
  view.setUint16(2, 42, true);
  view.setUint32(4, 8, true);
  view.setUint16(8, 2, true);
  view.setUint16(10, 0x010f, true);
  view.setUint16(12, 2, true);
  view.setUint32(14, make.length, true);
  view.setUint32(18, stringOffset, true);
  view.setUint16(22, 0x0132, true);
  view.setUint16(24, 2, true);
  view.setUint32(26, when.length, true);
  view.setUint32(30, stringOffset + make.length, true);
  bytes.set(make, stringOffset);
  bytes.set(when, stringOffset + make.length);
  return bytes;
}

function jpegWithExif(trailing = 0) {
  const tiff = tiffWithMakeAndDate();
  const header = new TextEncoder().encode("Exif\0\0");
  const payload = header.length + tiff.length;
  const segment = new Uint8Array(4 + payload);
  segment[0] = 0xff;
  segment[1] = 0xe1;
  segment[2] = (payload + 2) >> 8;
  segment[3] = (payload + 2) & 0xff;
  segment.set(header, 4);
  segment.set(tiff, 4 + header.length);
  const bytes = new Uint8Array(2 + segment.length + 2 + trailing);
  bytes[0] = 0xff;
  bytes[1] = 0xd8;
  bytes.set(segment, 2);
  const eoi = 2 + segment.length;
  bytes[eoi] = 0xff;
  bytes[eoi + 1] = 0xd9;
  bytes.fill(0x22, eoi + 2);
  return bytes;
}

function tiffWithGps(
  lat: [number, number, number],
  lon: [number, number, number],
  latRef = "N",
  lonRef = "E",
) {
  const bytes = new Uint8Array(132);
  const view = new DataView(bytes.buffer);
  bytes[0] = 0x49;
  bytes[1] = 0x49;
  view.setUint16(2, 42, true);
  view.setUint32(4, 8, true);
  view.setUint16(8, 1, true);
  view.setUint16(10, 0x8825, true);
  view.setUint16(12, 4, true);
  view.setUint32(14, 1, true);
  view.setUint32(18, 26, true);
  view.setUint16(26, 4, true);

  const entry = (offset: number, tag: number, type: number, count: number, value: number) => {
    view.setUint16(offset, tag, true);
    view.setUint16(offset + 2, type, true);
    view.setUint32(offset + 4, count, true);
    view.setUint32(offset + 8, value, true);
  };
  entry(28, 1, 2, 2, 0);
  bytes.set([latRef.charCodeAt(0), 0], 36);
  entry(40, 2, 5, 3, 82);
  entry(52, 3, 2, 2, 0);
  bytes.set([lonRef.charCodeAt(0), 0], 60);
  entry(64, 4, 5, 3, 108);
  [...lat, ...lon].forEach((value, index) => {
    const offset = index < 3 ? 82 + index * 8 : 108 + (index - 3) * 8;
    view.setUint32(offset, value, true);
    view.setUint32(offset + 4, 1, true);
  });

  const header = new TextEncoder().encode("Exif\0\0");
  const payload = new Uint8Array(header.length + bytes.length);
  payload.set(header);
  payload.set(bytes, header.length);
  const segment = new Uint8Array(4 + payload.length);
  segment.set([0xff, 0xe1, (payload.length + 2) >> 8, (payload.length + 2) & 0xff]);
  segment.set(payload, 4);
  const jpeg = new Uint8Array(2 + segment.length + 2);
  jpeg.set([0xff, 0xd8]);
  jpeg.set(segment, 2);
  jpeg.set([0xff, 0xd9], 2 + segment.length);
  return jpeg;
}

function webpWithTrailingBytes(declaredSizeExtra = 0, trailing = 0) {
  const chunk = new Uint8Array(12);
  chunk.set(new TextEncoder().encode("VP8 "), 0);
  const chunkView = new DataView(chunk.buffer);
  chunkView.setUint32(4, 4, true);
  chunk.set([1, 2, 3, 4], 8);
  const riffSize = 4 + chunk.length + declaredSizeExtra;
  const bytes = new Uint8Array(8 + 4 + chunk.length + trailing);
  const view = new DataView(bytes.buffer);
  bytes.set(new TextEncoder().encode("RIFF"), 0);
  view.setUint32(4, riffSize, true);
  bytes.set(new TextEncoder().encode("WEBP"), 8);
  bytes.set(chunk, 12);
  bytes.fill(0x22, 12 + chunk.length);
  return bytes;
}

function pngChunk(type: string, data: Uint8Array, corruptCrc = false) {
  const chunk = new Uint8Array(12 + data.length);
  const view = new DataView(chunk.buffer);
  view.setUint32(0, data.length);
  chunk.set(new TextEncoder().encode(type), 4);
  chunk.set(data, 8);
  let crc = 0xffffffff;
  for (let index = 4; index < 8 + data.length; index++) {
    crc ^= chunk[index] ?? 0;
    for (let bit = 0; bit < 8; bit++)
      crc = crc & 1 ? (crc >>> 1) ^ 0xedb88320 : crc >>> 1;
  }
  view.setUint32(8 + data.length, ((crc ^ 0xffffffff) >>> 0) ^ (corruptCrc ? 1 : 0));
  return chunk;
}

describe("formatExifDate", () => {
  it("prints the clock written in the file", () => {
    expect(formatExifDate("2026:10:15 16:42:00")).toBe("Oct 15, 2026 · 4:42 PM");
    expect(formatExifDate("2026:10:15 00:05:09")).toBe("Oct 15, 2026 · 12:05 AM");
  });

  it("rejects impossible calendar dates and accepts leap days", () => {
    expect(formatExifDate("2024:02:29 10:00:00")).toBe("Feb 29, 2024 · 10:00 AM");
    expect(formatExifDate("2025:02:29 10:00:00")).toBe("2025:02:29 10:00:00");
    expect(formatExifDate("2026:04:31 10:00:00")).toBe("2026:04:31 10:00:00");
    expect(formatExifDate("2026:04:30 10:00:59")).toBe("Apr 30, 2026 · 10:00 AM");
    expect(formatExifDate("2026:04:30 10:00:99")).toBe("2026:04:30 10:00:99");
    expect(formatExifDate("2026:04:30 10:00:00junk")).toBe("2026:04:30 10:00:00junk");
  });
});

describe("detectFormat", () => {
  it("requires a complete GIF signature", () => {
    expect(detectFormat(new TextEncoder().encode("GIF87a"))).toBe("GIF");
    expect(detectFormat(new TextEncoder().encode("GIF89a"))).toBe("GIF");
    expect(detectFormat(new TextEncoder().encode("GIFxxx"))).toBe("Unknown");
  });

});

describe("inspectContainer", () => {
  it("does not flag a few bytes of JPEG padding", () => {
    const bytes = Uint8Array.from([0xff, 0xd8, 0xff, 0xd9, 1, 2, 3, 4]);
    const report = inspectContainer(bytes, "photo.jpg");
    expect(report.format).toBe("JPEG");
    expect(report.flags).toEqual([]);
    expect(report.score).toBe(0);
    expect(report.structure.find((item) => item.label === "Data after image end")?.value).toBe("4 bytes");
  });

  it("flags a large trailer and ignores a later end marker inside it", () => {
    const bytes = Uint8Array.from([
      0xff, 0xd8, 0xff, 0xda, 0x00, 0x02, 0x11, 0x22, 0xff, 0xd9, ...new Array(40).fill(0x11),
      0xff, 0xd9,
    ]);
    const report = inspectContainer(bytes, "photo.jpg");
    expect(report.structure.find((item) => item.label === "Data after image end")?.value).toBe("42 bytes");
    expect(report.flags.some((flag) => flag.includes("after the image end"))).toBe(true);
    expect(report.score).toBe(40);
  });

  it("flags an extension that disagrees with the bytes", () => {
    const report = inspectContainer(Uint8Array.from([0xff, 0xd8, 0xff, 0xd9]), "photo.png");
    expect(report.flags).toEqual(["The filename extension does not match the file signature."]);
    expect(report.score).toBe(30);
  });

  it("reads JPEG EXIF without treating the thumbnail end as the file end", () => {
    const report = inspectContainer(jpegWithExif(), "shot.jpg");
    expect(report.exif.make).toBe("Canon");
    expect(report.exif.capturedAt).toBe("Oct 15, 2026 · 4:42 PM");
    expect(report.score).toBe(0);
  });

  it("flags invalid PNG core chunk lengths and order", () => {
    const signature = Uint8Array.from([137, 80, 78, 71, 13, 10, 26, 10]);
    const invalidHeader = pngChunk("IHDR", new Uint8Array(12));
    const invalidEnd = pngChunk("IEND", new Uint8Array([1]));
    const bytes = new Uint8Array(signature.length + invalidHeader.length + invalidEnd.length);
    bytes.set(signature, 0);
    bytes.set(invalidHeader, signature.length);
    bytes.set(invalidEnd, signature.length + invalidHeader.length);

    const report = inspectContainer(bytes, "damaged.png");
    expect(report.flags).toContain("PNG core chunks are missing, out of order, or have invalid lengths.");
    expect(report.score).toBe(35);
  });

  it("flags PNG chunks with mismatched CRC values", () => {
    const signature = Uint8Array.from([137, 80, 78, 71, 13, 10, 26, 10]);
    const ihdr = pngChunk("IHDR", new Uint8Array(13), true);
    const iend = pngChunk("IEND", new Uint8Array(0));
    const bytes = new Uint8Array(signature.length + ihdr.length + iend.length);
    bytes.set(signature, 0);
    bytes.set(ihdr, signature.length);
    bytes.set(iend, signature.length + ihdr.length);

    const report = inspectContainer(bytes, "damaged.png");
    expect(report.flags).toContain("1 PNG chunk checksum does not match.");
    expect(report.score).toBe(35);
  });

  it("reads EXIF stored in a PNG eXIf chunk", () => {
    const signature = Uint8Array.from([137, 80, 78, 71, 13, 10, 26, 10]);
    const ihdr = pngChunk("IHDR", new Uint8Array(13));
    const exif = pngChunk("eXIf", tiffWithMakeAndDate());
    const iend = pngChunk("IEND", new Uint8Array(0));
    const bytes = new Uint8Array(signature.length + ihdr.length + exif.length + iend.length);
    bytes.set(signature, 0);
    bytes.set(ihdr, signature.length);
    bytes.set(exif, signature.length + ihdr.length);
    bytes.set(iend, signature.length + ihdr.length + exif.length);
    const report = inspectContainer(bytes, "shot.png");
    expect(detectFormat(bytes)).toBe("PNG");
    expect(report.exif.make).toBe("Canon");
    expect(report.exif.capturedAt).toBe("Oct 15, 2026 · 4:42 PM");
  });

  it("rejects GPS coordinates with invalid minute or second components", () => {
    const valid = inspectContainer(jpegWithGps([40, 30, 0], [73, 15, 0]), "gps.jpg");
    expect(valid.exif.gps).toEqual({ lat: 40.5, lon: 73.25 });

    const invalid = inspectContainer(jpegWithGps([40, 60, 0], [73, 15, 0]), "gps.jpg");
    expect(invalid.exif.gps).toBeUndefined();
    expect(invalid.exifNotes).toContain(
      "GPS coordinate data is invalid or out of range.",
    );

    const invalidReference = inspectContainer(
      jpegWithGps([40, 30, 0], [73, 15, 0], "Q", "E"),
      "gps.jpg",
    );
    expect(invalidReference.exif.gps).toBeUndefined();
    expect(invalidReference.exifNotes).toContain(
      "GPS coordinate data is invalid or out of range.",
    );
  });

  it("checks the declared WebP RIFF boundary", () => {
    const withTrailer = inspectContainer(webpWithTrailingBytes(0, 40), "trailer.webp");
    expect(
      withTrailer.structure.find((item) => item.label === "Data after declared container")?.value,
    ).toBe("40 bytes");
    expect(withTrailer.flags).toContain("40 bytes appears after the declared RIFF container.");

    const truncated = inspectContainer(webpWithTrailingBytes(20), "truncated.webp");
    expect(truncated.flags).toContain(
      "The declared WebP RIFF size or chunk boundaries do not match the available file bytes.",
    );
  });

  it("reads a WebP EXIF chunk", () => {
    const tiff = tiffWithMakeAndDate();
    const header = new TextEncoder().encode("Exif\0\0");
    const payload = new Uint8Array(header.length + tiff.length);
    payload.set(header, 0);
    payload.set(tiff, header.length);
    const riffSize = 4 + 8 + payload.length;
    const bytes = new Uint8Array(8 + riffSize);
    const view = new DataView(bytes.buffer);
    bytes.set(new TextEncoder().encode("RIFF"), 0);
    view.setUint32(4, riffSize, true);
    bytes.set(new TextEncoder().encode("WEBP"), 8);
    bytes.set(new TextEncoder().encode("EXIF"), 12);
    view.setUint32(16, payload.length, true);
    bytes.set(payload, 20);
    const report = inspectContainer(bytes, "shot.webp");
    expect(report.format).toBe("WebP");
    expect(report.exif.make).toBe("Canon");
  });
});

describe("sniffImage", () => {
  it("accepts a JPEG when the browser leaves the type blank", async () => {
    const file = new File([Uint8Array.from([0xff, 0xd8, 0xff, 0xd9])], "shot.jpg", { type: "" });
    expect(await sniffImage(file)).toBe(true);
  });

  it("rejects a text file without rejecting the rest of a mixed drop by itself", async () => {
    const file = new File(["hello"], "notes.txt", { type: "text/plain" });
    expect(await sniffImage(file)).toBe(false);
  });
});

describe("reportFromAnalysis", () => {
  it("keeps the pixel check waiting and does not treat padding as suspicious", () => {
    const analysis = {
      fileName: "photo.jpg",
      fileSize: 4,
      format: "JPEG",
      mimeType: "image/jpeg",
      width: 2,
      height: 2,
      sha256: "abc",
      fileModified: null,
      metadata: [{ label: "Camera EXIF", value: "Not found", detail: "" }],
      structure: [
        { label: "File signature", value: "JPEG", detail: "" },
        { label: "Data after image end", value: "4 bytes", detail: "" },
      ],
      pixels: [],
      flags: [],
      score: 0,
      summary: "",
      gps: null,
      capturedAt: null,
      exifNotes: [],
      payload: { kind: "none", text: null },
    } satisfies ImageAnalysis;
    const report = reportFromAnalysis(analysis, null);
    expect(report.evidence.find((item) => item.id === "hidden")?.status).toBe("clean");
    expect(report.evidence.find((item) => item.id === "exif")?.status).toBe("clean");
    expect(report.level).toBe("Clean");
    expect(suspicionLevel(84)).toBe("Suspicious");
  });
});

describe("classifyPayload", () => {
  it("shows readable text and base64, and locks high-entropy bytes", () => {
    const text = new TextEncoder().encode("Meet at the side door");
    const encoded = new TextEncoder().encode(btoa("Meet at noon"));
    const random = Uint8Array.from({ length: 64 }, (_, index) => (index * 47 + 13) & 255);
    expect(classifyPayload(text)).toEqual({ kind: "text", text: "Meet at the side door" });
    expect(classifyPayload(encoded)).toEqual({ kind: "encoded", text: "Meet at noon" });
    expect(classifyPayload(random).kind).toBe("locked");
    expect(classifyPayload(random).text).toBeNull();

    const jpeg = jpegWithExif(0);
    const withText = new Uint8Array(jpeg.length + text.length);
    withText.set(jpeg);
    withText.set(text, jpeg.length);
    expect(inspectContainer(withText, "note.jpg").payload).toEqual({
      kind: "text",
      text: "Meet at the side door",
    });
  });
});
