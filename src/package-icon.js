import { lstat, open } from "node:fs/promises";
import path from "node:path";
import { crc32 } from "node:zlib";
import packlist from "npm-packlist";

const iconPath = "assets/icon.png";
const maxBytes = 512 * 1024;
const maxPixels = 2048 * 2048;
const signature = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);

export async function packageIconIssue(root, files) {
  const file = path.join(root, iconPath);
  try {
    if (!(await lstat(path.join(root, "assets"))).isDirectory()) return "package-icon-invalid";
    const stat = await lstat(file);
    if (!stat.isFile()) return "package-icon-invalid";
    if (stat.size > maxBytes) return "package-icon-oversized";
    const handle = await open(file, "r");
    try {
      const bytes = Buffer.alloc(stat.size);
      const { bytesRead } = await handle.read(bytes);
      if (bytesRead !== stat.size || !validPng(bytes)) return "package-icon-invalid";
      const width = bytes.readUInt32BE(16);
      const height = bytes.readUInt32BE(20);
      if (width * height > maxPixels) return "package-icon-pixel-limit";
    } finally {
      await handle.close();
    }
  } catch (error) {
    return error.code === "ENOENT" ? "package-icon-missing" : "package-icon-invalid";
  }

  const packed = await packlist({ path: root, isProjectRoot: true, package: { files } }).catch(() => null);
  return packed && !packed.includes(iconPath) ? "package-icon-excluded" : null;
}

function validPng(bytes) {
  if (!bytes.subarray(0, 8).equals(signature)) return false;
  let imageBytes = 0;
  for (let offset = 8; offset + 12 <= bytes.length;) {
    const length = bytes.readUInt32BE(offset);
    const end = offset + 8 + length;
    if (end + 4 > bytes.length || bytes.readUInt32BE(end) !== crc32(bytes.subarray(offset + 4, end))) return false;
    const type = bytes.toString("latin1", offset + 4, offset + 8);
    if (offset === 8) {
      if (type !== "IHDR" || length !== 13 || !bytes.readUInt32BE(16) || !bytes.readUInt32BE(20)) return false;
    } else if (type === "IDAT") {
      imageBytes += length;
    } else if (type === "IEND") {
      return length === 0 && imageBytes > 0 && end + 4 === bytes.length;
    }
    offset = end + 4;
  }
  return false;
}
