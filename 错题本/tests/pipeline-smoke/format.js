const UNITS = ['B', 'KB', 'MB', 'GB', 'TB'];

/**
 * 把字节数格式化成人类可读的字符串。
 * @param {number} bytes 有限整数，且 >= 0
 * @returns {string}
 */
export function formatBytes(bytes) {
  if (typeof bytes !== 'number' || !Number.isFinite(bytes) || !Number.isInteger(bytes) || bytes < 0) {
    throw new TypeError('formatBytes: bytes must be a finite integer >= 0');
  }

  if (bytes === 0) return '0 B';
  if (bytes < 1024) return `${bytes} B`;

  // 按“舍入前”的数值决定单位：1048575 会停在 KB（1024.0 KB），而不是升到 MB。
  let value = bytes;
  let unitIndex = 0;
  while (value >= 1024 && unitIndex < UNITS.length - 1) {
    value /= 1024;
    unitIndex += 1;
  }

  return `${value.toFixed(1)} ${UNITS[unitIndex]}`;
}

/**
 * 从 64 位小写十六进制摘要里截取前 length 位。
 * @param {string} hex 长度为 64 的小写十六进制字符串
 * @param {number} [length=8] 4..64 之间的整数
 * @returns {string}
 */
export function shortDigest(hex, length = 8) {
  if (typeof hex !== 'string' || !/^[0-9a-f]{64}$/.test(hex)) {
    throw new TypeError('shortDigest: hex must be a 64-character lowercase hex string');
  }
  if (typeof length !== 'number' || !Number.isInteger(length) || length < 4 || length > 64) {
    throw new RangeError('shortDigest: length must be an integer between 4 and 64');
  }
  return hex.slice(0, length);
}
