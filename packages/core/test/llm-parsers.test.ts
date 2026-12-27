import { describe, expect, it } from 'vitest';
import {
  extractFallbackToolCalls,
  safeParseToolArguments,
  stripThinkingBlocks,
  ThinkStreamParser,
} from '@local-code/core';

describe('ThinkStreamParser', () => {
  it('splits inline <think> tags even across fragmented token chunks', () => {
    const parser = new ThinkStreamParser();
    const chunks = ['Hello ', '<thi', 'nk>plan ', 'step 1</th', 'ink>Done!'];
    let text = '';
    let thinking = '';

    for (const c of chunks) {
      const res = parser.push(c);
      text += res.text;
      thinking += res.thinking;
    }
    const tail = parser.flush();
    text += tail.text;
    thinking += tail.thinking;

    expect(thinking).toBe('plan step 1');
    expect(text).toBe('Hello Done!');
  });

  it('strips historical <think> blocks from previous assistant messages', () => {
    const raw = '<think>long internal chain of thought</think>\nFinal concise answer.';
    expect(stripThinkingBlocks(raw)).toBe('Final concise answer.');
  });
});

describe('tool-parser', () => {
  it('repairs minor trailing commas in JSON arguments', () => {
    const parsed = safeParseToolArguments('{"path": "src/index.ts",}');
    expect(parsed.parseError).toBeUndefined();
    expect(parsed.arguments).toEqual({ path: 'src/index.ts' });
  });

  it('returns structured parseError on invalid JSON', () => {
    const parsed = safeParseToolArguments('{"path": "unterminated');
    expect(parsed.parseError).toContain('Malformed JSON');
  });

  it('extracts fallback <tool_call> blocks for local models', () => {
    const content = `Let me inspect the file.
<tool_call>
{"name": "read_file", "arguments": {"path": "package.json", "start_line": 1}}
</tool_call>`;

    const result = extractFallbackToolCalls(content);
    expect(result.cleanedText).toBe('Let me inspect the file.');
    expect(result.toolCalls).toHaveLength(1);
    expect(result.toolCalls[0].name).toBe('read_file');
    expect(result.toolCalls[0].arguments).toEqual({ path: 'package.json', start_line: 1 });
  });
});
