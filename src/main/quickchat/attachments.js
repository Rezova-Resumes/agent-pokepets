"use strict";
// Image attachments for Quick Chat: checked in the main process before anything is uploaded.
//
// T3 Code accepts PNG, JPEG, GIF and WebP images, up to 10 MiB each and 8 per message. The type
// is taken from the file's contents, not its name or what the page claims, so a renamed file
// can't slip through as an image.

const crypto = require("node:crypto");

const MAX_IMAGES = 8;
const MAX_IMAGE_BYTES = 10 * 1024 * 1024;
const MAX_NAME = 255;
const TYPES = ["image/png", "image/jpeg", "image/gif", "image/webp"];
const EXT = { "image/png": "png", "image/jpeg": "jpg", "image/gif": "gif", "image/webp": "webp" };

class AttachmentError extends Error {
  constructor(message) {
    super(message);
    this.code = "invalid_attachment";
  }
}

/** The image type from the first bytes, or null. */
function sniff(buf) {
  if (buf.length >= 8 && buf[0] === 0x89 && buf.toString("latin1", 1, 4) === "PNG" && buf[4] === 0x0d && buf[5] === 0x0a) return "image/png";
  if (buf.length >= 3 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return "image/jpeg";
  if (buf.length >= 6 && /^GIF8[79]a$/.test(buf.toString("latin1", 0, 6))) return "image/gif";
  if (buf.length >= 12 && buf.toString("latin1", 0, 4) === "RIFF" && buf.toString("latin1", 8, 12) === "WEBP") return "image/webp";
  return null;
}

/** A file name T3 accepts: no folders or control characters, the right extension, ≤ 255 characters. */
function cleanName(name, mimeType, index) {
  let n = String(name ?? "")
    .split(/[\\/]/)
    .pop()
    .replace(/[\u0000-\u001f\u007f]/g, "")
    .trim();
  if (!n) n = `Image ${index + 1}`;
  const ext = EXT[mimeType];
  if (!new RegExp(`\\.(${ext}${ext === "jpg" ? "|jpeg" : ""})$`, "i").test(n)) n = `${n.replace(/\.[A-Za-z0-9]{1,5}$/, "")}.${ext}`;
  if (n.length > MAX_NAME) n = `${n.slice(0, MAX_NAME - ext.length - 2)}….${ext}`;
  return n;
}

/**
 * Checks images from the composer. `images` is [{ name, bytes }] with bytes as a Uint8Array.
 * Returns [{ name, mimeType, sizeBytes, sha256, bytes: Buffer }] or throws AttachmentError.
 */
function validateImages(images) {
  if (images == null) return [];
  if (!Array.isArray(images)) throw new AttachmentError("Attachments aren't in the expected form.");
  if (images.length > MAX_IMAGES) throw new AttachmentError(`Up to ${MAX_IMAGES} images per message.`);
  return images.map((img, i) => {
    const raw = img?.bytes;
    if (!(raw instanceof Uint8Array)) throw new AttachmentError("An attachment has no image data.");
    const bytes = Buffer.from(raw.buffer, raw.byteOffset, raw.byteLength);
    if (bytes.length === 0) throw new AttachmentError("An attachment is empty.");
    const mimeType = sniff(bytes);
    if (!mimeType) throw new AttachmentError(`${img?.name ? `“${String(img.name).slice(0, 60)}”` : "An attachment"} isn't a PNG, JPEG, GIF or WebP image.`);
    if (bytes.length > MAX_IMAGE_BYTES) throw new AttachmentError(`${cleanName(img?.name, mimeType, i)} is ${(bytes.length / 1048576).toFixed(1)} MB; images can be up to 10 MB.`);
    return { name: cleanName(img?.name, mimeType, i), mimeType, sizeBytes: bytes.length, sha256: crypto.createHash("sha256").update(bytes).digest("hex"), bytes };
  });
}

module.exports = { validateImages, sniff, cleanName, AttachmentError, MAX_IMAGES, MAX_IMAGE_BYTES, TYPES };
