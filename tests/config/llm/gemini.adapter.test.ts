// tests/config/llm/gemini.adapter.test.ts
import { describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import { GeminiAdapter } from '../../../src/llm/adapters/gemini.adapter.js';
import { AppError } from '../../../src/errors/app-error.js';

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

describe('GeminiAdapter', () => {
  it('1. sends x-goog-api-key header, maps systemInstruction, and strips $schema/additionalProperties', async () => {
    const mockFetch = vi.fn<typeof fetch>().mockResolvedValue(
      jsonResponse({
        candidates: [{ content: { parts: [{ text: 'Hi!' }] } }],
        usageMetadata: { promptTokenCount: 10, candidatesTokenCount: 5 },
      })
    );

    const adapter = new GeminiAdapter({ apiKey: 'AIzaFakeKey123', fetchFn: mockFetch });

    await adapter.generateResponse({
      messages: [
        { sessionId: 's1', role: 'system', content: 'You are 7A.' },
        { sessionId: 's1', role: 'user', content: 'Hello' },
      ],
      tools: [
        {
          name: 'remember',
          description: 'Save a fact',
          parameters: z.toJSONSchema(z.object({ text: z.string() })),
        },
      ],
    });

    const [url, init] = mockFetch.mock.calls[0]!;
    expect(String(url)).not.toContain('AIzaFakeKey123');
    expect((init?.headers as Record<string, string>)['x-goog-api-key']).toBe('AIzaFakeKey123');

    const sentBody = JSON.parse(init?.body as string);
    expect(sentBody.systemInstruction).toEqual({ parts: [{ text: 'You are 7A.' }] });

    const declParams = sentBody.tools[0].functionDeclarations[0].parameters;
    expect(declParams.$schema).toBeUndefined();
    expect(declParams.additionalProperties).toBeUndefined();
  });

  it('2. parses functionCall into tool_calls and maps role:tool back to functionResponse', async () => {
    const mockFetch = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(
        jsonResponse({
          candidates: [
            { content: { parts: [{ functionCall: { name: 'get_current_time', args: {} } }] } },
          ],
          usageMetadata: { promptTokenCount: 20, candidatesTokenCount: 8 },
        })
      )
      .mockResolvedValueOnce(
        jsonResponse({
          candidates: [{ content: { parts: [{ text: 'It is 10 AM.' }] } }],
          usageMetadata: { promptTokenCount: 35, candidatesTokenCount: 6 },
        })
      );

    const adapter = new GeminiAdapter({ apiKey: 'AIzaFakeKey123', fetchFn: mockFetch });

    // Turn 1: Gemini requests tool call
    const res1 = await adapter.generateResponse({
      messages: [{ sessionId: 's1', role: 'user', content: 'What time is it?' }],
    });

    expect(res1.type).toBe('tool_calls');
    if (res1.type !== 'tool_calls') throw new Error('Expected tool_calls');

    const call = res1.calls[0]!;
    expect(call.name).toBe('get_current_time');

    // Turn 2: Send tool observation back -> verify functionResponse uses tool name
    await adapter.generateResponse({
      messages: [
        { sessionId: 's1', role: 'user', content: 'What time is it?' },
        { sessionId: 's1', role: 'assistant', content: '', toolCalls: [call] },
        { sessionId: 's1', role: 'tool', toolCallId: call.id, content: '{"time":"10:00"}' },
      ],
    });

    const sentTurn2 = JSON.parse(mockFetch.mock.calls[1]![1]?.body as string);
    expect(sentTurn2.contents[2].parts[0].functionResponse).toEqual({
      name: 'get_current_time',
      response: { time: '10:00' },
    });
  });

  it('3. parses final text parts and usageMetadata', async () => {
    const mockFetch = vi.fn<typeof fetch>().mockResolvedValue(
      jsonResponse({
        candidates: [{ content: { parts: [{ text: 'Hello! ' }, { text: 'How can I help?' }] } }],
        usageMetadata: { promptTokenCount: 42, candidatesTokenCount: 11 },
      })
    );

    const adapter = new GeminiAdapter({ apiKey: 'AIzaFakeKey123', fetchFn: mockFetch });

    const res = await adapter.generateResponse({
      messages: [{ sessionId: 's1', role: 'user', content: 'Hi' }],
    });

    expect(res).toEqual({
      type: 'final',
      content: 'Hello! How can I help?',
      usage: { inputTokens: 42, outputTokens: 11 },
    });
  });

  it('4. throws AppError on HTTP 401 and 500 responses', async () => {
    const mockFetch = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(jsonResponse({ error: 'unauthorized' }, 401))
      .mockResolvedValueOnce(jsonResponse({ error: 'server error' }, 500));

    const adapter = new GeminiAdapter({ apiKey: 'AIzaFakeKey123', fetchFn: mockFetch });
    const payload = { messages: [{ sessionId: 's1', role: 'user' as const, content: 'Hi' }] };

    await expect(adapter.generateResponse(payload)).rejects.toSatisfy(
      (err: unknown) => err instanceof AppError && err.statusCode === 400
    );

    await expect(adapter.generateResponse(payload)).rejects.toSatisfy(
      (err: unknown) => err instanceof AppError && err.statusCode === 502
    );
  });
});
