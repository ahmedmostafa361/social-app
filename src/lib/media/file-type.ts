export type MediaKind = "image" | "video";

export interface MediaFormat {
    mimeType: string;
    extension: string;
    kind: MediaKind;
}

export const MEDIA_FORMATS: readonly MediaFormat[] = Object.freeze([
    { mimeType: "image/jpeg", extension: "jpg", kind: "image" },
    { mimeType: "image/png", extension: "png", kind: "image" },
    { mimeType: "image/webp", extension: "webp", kind: "image" },
    { mimeType: "image/gif", extension: "gif", kind: "image" },
    { mimeType: "video/mp4", extension: "mp4", kind: "video" },
    { mimeType: "video/quicktime", extension: "mov", kind: "video" },
    { mimeType: "video/webm", extension: "webm", kind: "video" },
]);

export const MAX_FILE_SIZE: Readonly<Record<MediaKind, number>> = Object.freeze({
    image: 5 * 1024 * 1024,
    video: 50 * 1024 * 1024,
});

export const SIGNATURE_BYTES = 16;

const HEIF_BRANDS = new Set(["heic", "heix", "hevc", "hevx", "mif1", "msf1", "avif"]);

const formatOf = (mimeType: string): MediaFormat | null =>
    MEDIA_FORMATS.find((format) => format.mimeType === mimeType) ?? null;

export const findFormat = (mimeType: string, kinds: readonly MediaKind[]): MediaFormat | null => {
    const format = formatOf(mimeType.toLowerCase());
    return format && kinds.includes(format.kind) ? format : null;
};

const startsWith = (buffer: Buffer, bytes: number[], offset = 0): boolean =>
    buffer.length >= offset + bytes.length && bytes.every((byte, index) => buffer[offset + index] === byte);

const ascii = (buffer: Buffer, start: number, end: number): string => buffer.subarray(start, end).toString("latin1");

export const detectFormat = (buffer: Buffer): MediaFormat | null => {
    if (startsWith(buffer, [0xff, 0xd8, 0xff])) return formatOf("image/jpeg");
    if (startsWith(buffer, [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])) return formatOf("image/png");
    if (ascii(buffer, 0, 6) === "GIF87a" || ascii(buffer, 0, 6) === "GIF89a") return formatOf("image/gif");
    if (ascii(buffer, 0, 4) === "RIFF" && ascii(buffer, 8, 12) === "WEBP") return formatOf("image/webp");
    if (startsWith(buffer, [0x1a, 0x45, 0xdf, 0xa3])) return formatOf("video/webm");
    if (ascii(buffer, 4, 8) === "ftyp") {
        const brand = ascii(buffer, 8, 12);
        if (HEIF_BRANDS.has(brand)) return null;
        return formatOf(brand === "qt  " ? "video/quicktime" : "video/mp4");
    }
    return null;
};
