import crypto from "node:crypto";

const unique = (): Buffer => Buffer.from(crypto.randomUUID());

export const png = (): Buffer =>
    Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), unique()]);

export const jpeg = (): Buffer => Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), unique()]);

export const gif = (): Buffer => Buffer.concat([Buffer.from("GIF89a"), unique()]);

export const mp4 = (): Buffer =>
    Buffer.concat([Buffer.from([0x00, 0x00, 0x00, 0x18]), Buffer.from("ftypisom"), unique()]);

export const notAnImage = (): Buffer => Buffer.from("this is plain text, not an image");

export const image = (name = "photo.png") => ({ buffer: png(), filename: name, contentType: "image/png" });

export const fakeImage = (name = "photo.png") => ({
    buffer: notAnImage(),
    filename: name,
    contentType: "image/png",
});

export const video = (name = "clip.mp4") => ({ buffer: mp4(), filename: name, contentType: "video/mp4" });
