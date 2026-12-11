import { describe, expect, it } from 'vitest';
import { buildAskUserResponse, parseAskUserArguments } from '../askUserResponse';

describe('parseAskUserArguments', () => {
  it('解析问题、选项与多选标记', () => {
    const payload = parseAskUserArguments(
      JSON.stringify({
        question: '选哪个？',
        options: [{ label: 'A', description: '甲' }, { label: 'B' }],
        allowMultiple: true,
      }),
    );

    expect(payload).toEqual({
      question: '选哪个？',
      options: [{ label: 'A', description: '甲' }, { label: 'B' }],
      allowMultiple: true,
    });
  });

  it('无选项时只能自由输入', () => {
    const payload = parseAskUserArguments(JSON.stringify({ question: '补充说明', allowMultiple: true }));

    expect(payload).toEqual({ question: '补充说明', options: [], allowMultiple: false });
  });

  it('过滤无 label 的非法选项', () => {
    const payload = parseAskUserArguments(
      JSON.stringify({ question: 'q', options: [{ label: 'A' }, { description: '缺 label' }] }),
    );

    expect(payload?.options).toEqual([{ label: 'A' }]);
    expect(payload?.allowMultiple).toBe(false);
  });

  it('未成形或非法 JSON 返回 null（不弹层）', () => {
    expect(parseAskUserArguments('')).toBeNull();
    expect(parseAskUserArguments('{"question":"')).toBeNull();
    expect(parseAskUserArguments('null')).toBeNull();
    expect(parseAskUserArguments('{"question":"  "}')).toBeNull();
  });
});

describe('buildAskUserResponse', () => {
  it('自由输入优先于选项', () => {
    expect(buildAskUserResponse(['A', 'B'], '  自己写  ')).toEqual({ text: '自己写' });
  });

  it('无自由输入时回填选中项', () => {
    expect(buildAskUserResponse(['A', ' B '], '   ')).toEqual({ selected: ['A', 'B'] });
  });

  it('两者皆空返回 null，禁止提交', () => {
    expect(buildAskUserResponse([], '')).toBeNull();
    expect(buildAskUserResponse(['  '], '   ')).toBeNull();
  });
});
