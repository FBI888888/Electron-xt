import { createRequire } from 'node:module';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

const require = createRequire(join(process.cwd(), 'package.json'));
const {
  parseStringList,
  parseApiResponse,
  formatGender,
  formatPercentFromInt,
  formatFenToYuan,
  formatDistributionData,
} = require('./main/xingtuApi.js') as {
  parseStringList: (value: unknown) => string[];
  parseApiResponse: (
    response: { statusCode: number; headers?: Record<string, string>; data?: string; error?: string },
    apiName: string,
    fallbackMessage: string,
  ) => {
    success: boolean;
    message?: string;
    errorCode?: string;
    authExpired?: boolean;
    rateLimited?: boolean;
    nonRetryable?: boolean;
    result?: Record<string, unknown>;
  };
  formatGender: (gender: unknown) => string;
  formatPercentFromInt: (num: unknown, decimals?: number) => string;
  formatFenToYuan: (num: unknown, decimals?: number) => string;
  formatDistributionData: (
    items: Array<{ distribution_key?: string; key?: string; distribution_value?: unknown; value?: unknown }>,
    options?: { decimals?: number; keyMap?: Record<string, string> | null; join?: string; sortDesc?: boolean; limit?: number; separator?: string },
  ) => string;
};

describe('xingtuApi 响应与字段解析', () => {
  it('parseStringList 兼容数组、JSON 字符串数组、普通字符串与空值', () => {
    expect(parseStringList(['汽车', '测评'])).toEqual(['汽车', '测评']);
    expect(parseStringList('[]')).toEqual([]);
    expect(parseStringList('["测评","汽车"]')).toEqual(['测评', '汽车']);
    expect(parseStringList('剧情向')).toEqual(['剧情向']);
    expect(parseStringList('')).toEqual([]);
    expect(parseStringList(null)).toEqual([]);
    expect(parseStringList(undefined)).toEqual([]);
  });

  it('parseApiResponse 正确识别成功响应', () => {
    const parsed = parseApiResponse(
      {
        statusCode: 200,
        headers: {},
        data: JSON.stringify({ base_resp: { status_code: 0, status_message: 'Success' }, nick_name: '学长说车' }),
      },
      'getAuthorBaseInfo',
      '获取失败',
    );
    expect(parsed.success).toBe(true);
    expect(parsed.result?.nick_name).toBe('学长说车');
  });

  it('parseApiResponse 识别 11001 与网关未登录头并标记为不可重试的登录失效', () => {
    const byCode = parseApiResponse(
      {
        statusCode: 200,
        headers: {},
        data: JSON.stringify({ base_resp: { status_code: 11001, status_message: '用户未登录[123]' } }),
      },
      'getAuthorBaseInfo',
      '获取失败',
    );
    expect(byCode).toMatchObject({
      success: false,
      errorCode: 'AUTH_EXPIRED',
      authExpired: true,
      nonRetryable: true,
    });
    expect(byCode.message).toContain('用户未登录');

    const byHeader = parseApiResponse(
      {
        statusCode: 200,
        headers: { 'x-tt-agw-login': '1' },
        data: '',
      },
      'getAuthorBaseInfo',
      '获取失败',
    );
    expect(byHeader).toMatchObject({
      success: false,
      errorCode: 'AUTH_EXPIRED',
      authExpired: true,
      nonRetryable: true,
    });
  });

  it('parseApiResponse 识别 bdturing-verify 空响应风控头', () => {
    const res = parseApiResponse(
      {
        statusCode: 200,
        headers: { 'bdturing-verify': '{"code":"10000","type":"verify"}' },
        data: '',
      },
      'getBusinessCardInfo',
      '获取失败',
    );
    expect(res).toMatchObject({
      success: false,
      errorCode: 'RATE_LIMITED',
      rateLimited: true,
    });
    expect(res.message).toContain('bdturing-verify');
  });

  it('parseApiResponse 识别 10003 并保留服务端原始提示且不重试', () => {
    const res = parseApiResponse(
      {
        statusCode: 200,
        headers: {},
        data: JSON.stringify({ base_resp: { status_code: 10003, status_message: '您的客户权益等级过低' } }),
      },
      'searchAuthorByDouyinUrl',
      '搜索失败',
    );
    expect(res).toMatchObject({
      success: false,
      errorCode: 'PERMISSION_OR_NOT_FOUND',
      nonRetryable: true,
      message: '您的客户权益等级过低',
    });
  });

  it('formatGender 正确识别男(1)、女(2)与未知值', () => {
    expect(formatGender(1)).toBe('男');
    expect(formatGender('1')).toBe('男');
    expect(formatGender(2)).toBe('女');
    expect(formatGender('2')).toBe('女');
    expect(formatGender(0)).toBe('');
    expect(formatGender(undefined)).toBe('');
  });

  it('formatPercentFromInt 按万分比正确换算为百分比', () => {
    expect(formatPercentFromInt(187)).toBe('1.9%');
    expect(formatPercentFromInt(247)).toBe('2.5%');
    expect(formatPercentFromInt(1030)).toBe('10.3%');
    expect(formatPercentFromInt(358)).toBe('3.6%');
    expect(formatPercentFromInt(0)).toBe('0.0%');
    expect(formatPercentFromInt(undefined)).toBe('');
  });

  it('formatFenToYuan 将分转换为元并保留空值语义', () => {
    expect(formatFenToYuan('66')).toBe('0.66');
    expect(formatFenToYuan('850')).toBe('8.50');
    expect(formatFenToYuan('1479')).toBe('14.79');
    expect(formatFenToYuan('')).toBe('');
    expect(formatFenToYuan(undefined)).toBe('');
  });

  it('formatDistributionData 支持分隔符与先按全量算占比再降序截断 TOP10', () => {
    expect(
      formatDistributionData(
        [
          { distribution_key: '18-23', distribution_value: 404 },
          { distribution_key: '24-30', distribution_value: 596 },
        ],
        { decimals: 1, separator: ':' },
      ),
    ).toBe('18-23:40.4%、24-30:59.6%');

    const provinces = Array.from({ length: 12 }, (_, idx) => ({
      distribution_key: `P${idx + 1}`,
      distribution_value: idx < 2 ? 50 : 90,
    }));
    // Total sum = 2*50 + 10*90 = 1000, so top 10 (all 90s) are 9.0% each, NOT 10.0%!
    const top10 = formatDistributionData(provinces, { decimals: 1, sortDesc: true, limit: 10 });
    const parts = top10.split('、');
    expect(parts).toHaveLength(10);
    expect(parts.every((entry) => entry.endsWith('9.0%'))).toBe(true);
  });
});
