import test, { describe } from 'node:test';
import assert from 'node:assert/strict';

import { formatBytes, shortDigest } from './format.js';

const HEX64 = '0123456789abcdef'.repeat(4);

describe('formatBytes', () => {
  describe('入参校验', () => {
    const invalid = [
      ['负数', -1],
      ['负的极大值', -1024],
      ['小数', 1.5],
      ['NaN', NaN],
      ['Infinity', Infinity],
      ['-Infinity', -Infinity],
      ['字符串数字', '1024'],
      ['空字符串', ''],
      ['null', null],
      ['undefined', undefined],
      ['布尔值', true],
      ['普通对象', {}],
      ['数组', [1024]],
      ['BigInt', 1024n],
    ];

    for (const [label, value] of invalid) {
      test(`${label} 抛 TypeError 且消息包含 bytes`, () => {
        assert.throws(() => formatBytes(value), (err) => {
          assert.ok(err instanceof TypeError, `应抛 TypeError，实际 ${err?.constructor?.name}`);
          assert.match(err.message, /bytes/);
          return true;
        });
      });
    }
  });

  describe('B 级', () => {
    test('0 返回 "0 B"', () => {
      assert.equal(formatBytes(0), '0 B');
    });

    test('小于 1024 时是整数、无小数点', () => {
      assert.equal(formatBytes(1), '1 B');
      assert.equal(formatBytes(999), '999 B');
      assert.equal(formatBytes(1023), '1023 B');
    });
  });

  describe('KB 及以上', () => {
    test('1024 返回 "1.0 KB"（恰好一位小数）', () => {
      assert.equal(formatBytes(1024), '1.0 KB');
    });

    test('1536 返回 "1.5 KB"', () => {
      assert.equal(formatBytes(1536), '1.5 KB');
    });

    test('1048575 按舍入前数值选单位，返回 "1024.0 KB" 而不是升 MB', () => {
      assert.equal(formatBytes(1048575), '1024.0 KB');
    });

    test('1048576 返回 "1.0 MB"', () => {
      assert.equal(formatBytes(1048576), '1.0 MB');
    });

    test('1024 ** 3 返回 "1.0 GB"', () => {
      assert.equal(formatBytes(1024 ** 3), '1.0 GB');
    });

    test('1024 ** 4 返回 "1.0 TB"', () => {
      assert.equal(formatBytes(1024 ** 4), '1.0 TB');
    });

    test('TB 封顶：1125899906842624 返回 "1024.0 TB"', () => {
      assert.equal(formatBytes(1125899906842624), '1024.0 TB');
    });

    test('TB 封顶：超过 1024 TB 仍是 TB 单位', () => {
      assert.equal(formatBytes(1024 ** 5), '1024.0 TB');
    });

    test('格式恒为 "<数字> <单位>"，一位小数', () => {
      for (const bytes of [1024, 1536, 1048576, 5 * 1024 ** 3, 1024 ** 4]) {
        assert.match(formatBytes(bytes), /^\d+\.\d [A-Z]+$/);
      }
    });
  });
});

describe('shortDigest', () => {
  describe('hex 校验', () => {
    const invalidHex = [
      ['大写十六进制', '0123456789ABCDEF'.repeat(4)],
      ['长度 63', HEX64.slice(0, 63)],
      ['长度 65', HEX64 + 'a'],
      ['空字符串', ''],
      ['含非十六进制字符', 'g'.repeat(64)],
      ['含连字符', '0123456789abcdef-'.padEnd(64, '0')],
      ['数字', 123],
      ['null', null],
      ['undefined', undefined],
      ['对象', {}],
      ['数组', [HEX64]],
    ];

    for (const [label, value] of invalidHex) {
      test(`${label} 抛 TypeError`, () => {
        assert.throws(() => shortDigest(value), TypeError);
      });
    }
  });

  describe('length 校验', () => {
    const invalidLength = [
      ['3（小于下界）', 3],
      ['0', 0],
      ['负数', -8],
      ['65（大于上界）', 65],
      ['小数 8.5', 8.5],
      ['NaN', NaN],
      ['Infinity', Infinity],
      ['字符串 "8"', '8'],
      ['null', null],
      ['对象', {}],
    ];

    for (const [label, value] of invalidLength) {
      test(`${label} 抛 RangeError`, () => {
        assert.throws(() => shortDigest(HEX64, value), RangeError);
      });
    }
  });

  describe('正常截取', () => {
    test('默认截取前 8 位', () => {
      assert.equal(shortDigest(HEX64), HEX64.slice(0, 8));
      assert.equal(shortDigest(HEX64), '01234567');
    });

    test('下界 length = 4', () => {
      assert.equal(shortDigest(HEX64, 4), '0123');
    });

    test('上界 length = 64 返回完整摘要', () => {
      assert.equal(shortDigest(HEX64, 64), HEX64);
    });

    test('中间值 length = 16', () => {
      assert.equal(shortDigest(HEX64, 16), HEX64.slice(0, 16));
    });
  });

  describe('校验顺序', () => {
    test('hex 非法时优先抛 TypeError，即使 length 也非法', () => {
      assert.throws(() => shortDigest('not-hex', 1), TypeError);
    });
  });
});
